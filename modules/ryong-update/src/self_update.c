/* SPDX-License-Identifier: MIT */
/*
 * Firmware update over the keyboard's own Studio connection (Bluetooth or USB), for keys.ryong.com.
 *
 * Browsers can't reach the Adafruit bootloader over Bluetooth (Chrome blocklists its legacy DFU
 * service), and that bootloader can't apply an image staged by the application. So the running
 * firmware takes the new image itself:
 *  1. Begin/Write: the image goes, in order, into the staging partition (ryong_stage_partition).
 *     Nothing outside staging changes; an interrupted transfer leaves the keyboard as it was.
 *  2. Finish: SHA-256 of what was staged must match Begin's, the vector table must point into the
 *     application area, and the image must carry this keyboard's model tag (a Cheeto image can't go
 *     onto an Oreo). Studio must be unlocked for all of it (secured subsystem).
 *  3. Apply: interrupts off, a routine running from RAM erases the application area, copies the
 *     staged image over it and resets. The first two words (the vector table's stack pointer and
 *     reset address) are written last: until then the bootloader sees no application and stays in
 *     its USB drive mode, so a power loss mid-copy is recovered by copying a .uf2 as usual.
 * The bootloader itself (0xF4000 and up) is never written, except its settings page when it holds
 * an application CRC (left by a Bluetooth DFU install): that CRC is cleared, as a .uf2 install does.
 */
#include <errno.h>
#include <string.h>
#include <pb_decode.h>
#include <zephyr/kernel.h>
#include <zephyr/storage/flash_map.h>
#include <zephyr/linker/section_tags.h>
#include <zephyr/logging/log.h>
#include <soc.h>
#include <tinycrypt/sha256.h>
#include <tinycrypt/constants.h>
#include <zmk/studio/custom.h>
#include <ryong/self_update.pb.h>

LOG_MODULE_DECLARE(zmk, CONFIG_ZMK_LOG_LEVEL);

#define STAGE_ID FIXED_PARTITION_ID(ryong_stage_partition)
#define STAGE_ADDR FIXED_PARTITION_OFFSET(ryong_stage_partition)
#define STAGE_SIZE FIXED_PARTITION_SIZE(ryong_stage_partition)
#define APP_ADDR FIXED_PARTITION_OFFSET(code_partition)
#define APP_SIZE FIXED_PARTITION_SIZE(code_partition)
#define MAX_IMAGE MIN(STAGE_SIZE, APP_SIZE)
#define PAGE 4096u
#define CHUNK 496u /* data per Write that, with its offset and framing, fits the 512-byte request payload */
/* Adafruit nRF52 bootloader settings page (bootloader_settings_t: bank_0, bank_0_crc, ...) */
#define BL_SETTINGS 0x000FF000u
#define BANK_VALID_APP 0x0001u

BUILD_ASSERT(STAGE_ADDR >= APP_ADDR + APP_SIZE || STAGE_ADDR + STAGE_SIZE <= APP_ADDR,
             "staging must not overlap the application");
BUILD_ASSERT(STAGE_ADDR % PAGE == 0 && APP_ADDR % PAGE == 0, "page-aligned partitions");
BUILD_ASSERT(STAGE_ADDR + STAGE_SIZE <= 0xF4000u && APP_ADDR + APP_SIZE <= 0xF4000u, "below the bootloader");
BUILD_ASSERT(sizeof(CONFIG_RYONG_UPDATE_MODEL) <= 40);
BUILD_ASSERT(sizeof(CONFIG_RYONG_UPDATE_BUILD_ID) <= 65);

/* Every image carries its model; Finish looks for this keyboard's tag in the staged image. */
#define MODEL_TAG "\001RYONG-MODEL:" CONFIG_RYONG_UPDATE_MODEL "\002"
__used const char ryong_model_tag[] = MODEL_TAG;

static struct zmk_rpc_custom_subsystem_meta meta = {.security = ZMK_STUDIO_RPC_HANDLER_SECURED};
static bool handle(const zmk_custom_CallRequest *request, pb_callback_t *response);
ZMK_RPC_CUSTOM_SUBSYSTEM(ryong__self_update, &meta, handle);
ZMK_RPC_CUSTOM_SUBSYSTEM_RESPONSE_BUFFER(ryong__self_update, ryong_self_update_Response);

static struct {
    bool active, verified;
    uint32_t size, next;
    uint8_t sha[32];
} st;
static uint32_t settings_copy[PAGE / 4];
static bool fix_settings;

#define NVMC_WAIT() do { } while (NRF_NVMC->READY == NVMC_READY_READY_Busy)

/* Never inlined: inlined into apply() it would run from the flash it erases.
 * Runs from RAM with interrupts off: erases the application, copies the staged image, resets.
 * Only volatile register and word accesses: no call into flash, which is being erased. */
static __ramfunc __noinline FUNC_NORETURN void copy_and_reset(uint32_t dst, uint32_t src, uint32_t len, bool fix) {
    volatile uint32_t *d = (volatile uint32_t *)dst;
    const volatile uint32_t *s = (const volatile uint32_t *)src;
    uint32_t words = (len + 3u) / 4u;
    uint32_t end = dst + ((len + PAGE - 1u) & ~(PAGE - 1u));

    NRF_NVMC->CONFIG = NVMC_CONFIG_WEN_Een;
    NVMC_WAIT();
    for (uint32_t p = dst; p < end; p += PAGE) {
        NRF_NVMC->ERASEPAGE = p;
        NVMC_WAIT();
    }
    if (fix) {
        NRF_NVMC->ERASEPAGE = BL_SETTINGS;
        NVMC_WAIT();
    }
    NRF_NVMC->CONFIG = NVMC_CONFIG_WEN_Wen;
    NVMC_WAIT();
    for (uint32_t i = 2; i < words; i++) {
        d[i] = s[i];
        NVMC_WAIT();
    }
    if (fix) {
        volatile uint32_t *b = (volatile uint32_t *)BL_SETTINGS;
        for (uint32_t i = 0; i < PAGE / 4u; i++) {
            b[i] = settings_copy[i];
            NVMC_WAIT();
        }
    }
    /* the vector table last: until now the bootloader sees no application */
    d[1] = s[1];
    NVMC_WAIT();
    d[0] = s[0];
    NVMC_WAIT();
    NRF_NVMC->CONFIG = NVMC_CONFIG_WEN_Ren;
    NVMC_WAIT();
    __DSB();
    SCB->AIRCR = (0x5FAUL << SCB_AIRCR_VECTKEY_Pos) | SCB_AIRCR_SYSRESETREQ_Msk;
    __DSB();
    for (;;) {
    }
}

static void apply(struct k_work *work) {
    ARG_UNUSED(work);
    if (!st.verified) return;
    const volatile uint16_t *bl = (const volatile uint16_t *)BL_SETTINGS;
    fix_settings = bl[0] == BANK_VALID_APP && bl[1] != 0;
    if (fix_settings) {
        memcpy(settings_copy, (const void *)BL_SETTINGS, PAGE);
        ((uint16_t *)settings_copy)[1] = 0; /* bank_0_crc 0: no CRC check, as after a .uf2 install */
    }
    LOG_INF("Self update: applying %u bytes", st.size);
    k_msleep(50);
    (void)irq_lock();
    __disable_irq();
    copy_and_reset(APP_ADDR, STAGE_ADDR, st.size, fix_settings);
}
static K_WORK_DELAYABLE_DEFINE(apply_work, apply);

/* Writes collect in RAM and go to flash a page at a time: one erase and one write per 4 KB. A flash
 * operation waits for a gap in the Bluetooth radio's schedule (even while the update comes over
 * USB), so one per request made the transfer slow. The page buffer is settings_copy, which is only
 * used later, by apply. */
#define page_buf ((uint8_t *)settings_copy)

static int flush_page(const struct flash_area *fa, uint32_t base) {
    int rc = flash_area_erase(fa, base, PAGE);
    if (!rc) rc = flash_area_write(fa, base, page_buf, PAGE);
    memset(page_buf, 0xff, PAGE);
    return rc;
}

static int stage_write(const struct flash_area *fa, uint32_t offset, const uint8_t *data, uint32_t len) {
    while (len) {
        uint32_t in = offset % PAGE, n = MIN(len, PAGE - in);
        memcpy(page_buf + in, data, n);
        offset += n;
        data += n;
        len -= n;
        if (offset % PAGE == 0) {
            int rc = flush_page(fa, offset - PAGE);
            if (rc) return rc;
        }
    }
    return 0;
}

/* SHA-256, vector table and model tag of the staged image. */
static int verify(const struct flash_area *fa) {
    struct tc_sha256_state_struct sha;
    uint8_t digest[32], buf[256 + sizeof(MODEL_TAG)];
    const size_t tag_len = sizeof(MODEL_TAG) - 1;
    bool tagged = false;
    size_t carry = 0;
    uint32_t vec[2];
    int rc = flash_area_read(fa, 0, vec, sizeof vec);
    if (rc) return rc;
    if (vec[0] < 0x20000000u || vec[0] > 0x20040000u) return -ENOEXEC;
    if (!(vec[1] & 1u) || vec[1] < APP_ADDR || vec[1] >= APP_ADDR + st.size) return -ENOEXEC;
    if (tc_sha256_init(&sha) != TC_CRYPTO_SUCCESS) return -EIO;
    for (uint32_t at = 0; at < st.size;) {
        uint32_t n = MIN(256u, st.size - at);
        rc = flash_area_read(fa, at, buf + carry, n);
        if (rc) return rc;
        if (tc_sha256_update(&sha, buf + carry, n) != TC_CRYPTO_SUCCESS) return -EIO;
        size_t have = carry + n;
        for (size_t i = 0; !tagged && i + tag_len <= have; i++) {
            if (buf[i] == ryong_model_tag[0] && !memcmp(buf + i, ryong_model_tag, tag_len)) tagged = true;
        }
        carry = MIN(have, tag_len - 1);
        memmove(buf, buf + have - carry, carry);
        at += n;
    }
    if (tc_sha256_final(digest, &sha) != TC_CRYPTO_SUCCESS) return -EIO;
    if (memcmp(digest, st.sha, sizeof digest)) return -EBADMSG;
    if (!tagged) return -EXDEV; /* built for another keyboard */
    return 0;
}

static bool handle(const zmk_custom_CallRequest *raw, pb_callback_t *encoded) {
    ryong_self_update_Response *r = ZMK_RPC_CUSTOM_SUBSYSTEM_RESPONSE_BUFFER_ALLOCATE(ryong__self_update, encoded);
    ryong_self_update_Request req = ryong_self_update_Request_init_zero;
    pb_istream_t stream = pb_istream_from_buffer(raw->payload.bytes, raw->payload.size);
    memset(r, 0, sizeof *r);
    r->error = EINVAL;
    r->max_size = MAX_IMAGE;
    r->chunk = CHUNK;
    strncpy(r->model, CONFIG_RYONG_UPDATE_MODEL, sizeof(r->model) - 1);
    strncpy(r->build_id, CONFIG_RYONG_UPDATE_BUILD_ID, sizeof(r->build_id) - 1);
    if (!pb_decode(&stream, ryong_self_update_Request_fields, &req)) return true;

    const struct flash_area *fa;
    if (flash_area_open(STAGE_ID, &fa)) {
        r->error = EIO;
        return true;
    }
    int rc = -EINVAL;
    switch (req.which_request_type) {
    case ryong_self_update_Request_info_tag:
        rc = 0;
        break;
    case ryong_self_update_Request_begin_tag: {
        const ryong_self_update_Begin *b = &req.request_type.begin;
        memset(&st, 0, sizeof st);
        if (strcmp(b->model, CONFIG_RYONG_UPDATE_MODEL)) rc = -EXDEV;
        else if (b->size < 8 || b->size > MAX_IMAGE) rc = -EFBIG;
        else if (b->sha256.size != sizeof st.sha) rc = -EINVAL;
        else {
            st.active = true;
            st.size = b->size;
            memset(page_buf, 0xff, PAGE);
            memcpy(st.sha, b->sha256.bytes, sizeof st.sha);
            rc = 0;
        }
        break;
    }
    case ryong_self_update_Request_write_tag: {
        const ryong_self_update_Write *w = &req.request_type.write;
        if (!st.active) rc = -EPERM;
        else if (w->offset != st.next) rc = -ESPIPE; /* in order only; next_offset says where */
        else if (!w->data.size || w->data.size > CHUNK || w->offset + w->data.size > st.size) rc = -EINVAL;
        else if (w->data.size % 4 && w->offset + w->data.size != st.size) rc = -EINVAL;
        else {
            rc = stage_write(fa, w->offset, w->data.bytes, w->data.size);
            if (!rc) st.next += w->data.size;
        }
        break;
    }
    case ryong_self_update_Request_finish_tag:
        if (!st.active || st.next != st.size) rc = -EPERM;
        else {
            rc = st.size % PAGE ? flush_page(fa, st.size & ~(PAGE - 1u)) : 0; /* the last, partial page */
            if (!rc) rc = verify(fa);
            st.verified = rc == 0;
            if (!rc && req.request_type.finish.apply) {
                st.active = false;
                rc = k_work_reschedule(&apply_work, K_MSEC(500)) < 0 ? -EIO : 0;
            }
        }
        break;
    }
    flash_area_close(fa);
    if (rc) LOG_WRN("Self update: request %d refused (%d)", req.which_request_type, rc);
    r->ok = rc == 0;
    r->error = rc < 0 ? (uint32_t)-rc : 0;
    r->next_offset = st.next;
    return true;
}
