/* SPDX-License-Identifier: MIT */
#include <errno.h>
#include <string.h>
#include <pb_decode.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log.h>
#include <zmk/studio/custom.h>
#include <ryong/settings.pb.h>
#include <ryong/settings_runtime.h>
#include <zephyr/bluetooth/bluetooth.h>
#include <zmk/ble.h>
#if IS_ENABLED(CONFIG_ZMK_BATTERY_REPORTING)
#include <zmk/battery.h>
#endif
#if IS_ENABLED(CONFIG_ZMK_RGB_UNDERGLOW)
#include <zmk/rgb_underglow.h>
#endif

LOG_MODULE_DECLARE(zmk, CONFIG_ZMK_LOG_LEVEL);

#define RYONG_SETTINGS_PROTOCOL 1

/* Secured: reading and changing settings both require Studio unlock. */
static struct zmk_rpc_custom_subsystem_meta meta = {.security = ZMK_STUDIO_RPC_HANDLER_SECURED};
static bool handle(const zmk_custom_CallRequest *request, pb_callback_t *response);
ZMK_RPC_CUSTOM_SUBSYSTEM(ryong__settings, &meta, handle);
ZMK_RPC_CUSTOM_SUBSYSTEM_RESPONSE_BUFFER(ryong__settings, ryong_settings_Response);

static void to_pb(const struct ry_light *l, ryong_settings_Light *p) {
    p->use = l->use;
    p->on_at_start = l->on_at_start;
    p->brightness = l->brightness;
    p->usb_only = l->usb_only;
}
static int from_pb(const ryong_settings_Light *p, bool has, struct ry_light *l) {
    if (!has || p->brightness > 100) return -EINVAL;
    l->use = p->use;
    l->on_at_start = p->on_at_start;
    l->brightness = (uint8_t)p->brightness;
    l->usb_only = p->usb_only;
    return 0;
}

static void fill_state(ryong_settings_Response *response) {
    struct ry_settings s;
    struct ry_rs_live live;
    ry_rs_get(&s);
    ry_rs_live(&live);
    response->which_response_type = ryong_settings_Response_state_tag;
    ryong_settings_State *st = &response->response_type.state;
    memset(st, 0, sizeof(*st));
    st->has_settings = true;
    st->settings.sleep_enabled = s.sleep_enabled;
    st->settings.sleep_minutes = s.sleep_minutes;
    st->settings.has_backlight = true;
    to_pb(&s.backlight, &st->settings.backlight);
    st->settings.has_underglow = true;
    to_pb(&s.underglow, &st->settings.underglow);
    st->settings.has_bt_indicator = true;
    st->settings.bt_indicator.use = s.indicator.use;
    st->settings.bt_indicator.brightness = s.indicator.brightness;
    st->settings.bt_indicator.hide_connected = s.indicator.hidden & RY_RS_IND_CONNECTED;
    st->settings.bt_indicator.hide_waiting = s.indicator.hidden & RY_RS_IND_WAITING;
    st->settings.bt_indicator.hide_pairing = s.indicator.hidden & RY_RS_IND_PAIRING;
    st->settings.bt_indicator.hide_cleared = s.indicator.hidden & RY_RS_IND_CLEARED;
    st->has_caps = true;
    st->caps.backlight = live.has_backlight;
    st->caps.underglow = live.has_underglow;
    st->caps.sleep_max_minutes = IS_ENABLED(CONFIG_ZMK_SLEEP) ? RY_RS_SLEEP_MAX_MIN : 0;
    st->caps.ble_update = IS_ENABLED(CONFIG_RYONG_BLE_DFU_ENTRY);
    st->caps.bt_indicator = IS_ENABLED(CONFIG_ZMK_BLE_BACKLIGHT_INDICATOR);
    st->backlight_on = live.backlight_on;
    st->underglow_on = live.underglow_on;
    st->usb_powered = live.usb_powered;
    st->protocol_version = RYONG_SETTINGS_PROTOCOL;
#if IS_ENABLED(CONFIG_ZMK_BATTERY_REPORTING)
    st->has_battery = true;
    st->battery_percent = MIN(zmk_battery_state_of_charge(), 100);
#endif
#if IS_ENABLED(CONFIG_ZMK_RGB_UNDERGLOW)
    {
        struct zmk_led_hsb c = zmk_rgb_underglow_calc_hue(0);
        st->has_underglow_style = true;
        st->underglow_style.effect = (uint32_t)zmk_rgb_underglow_calc_effect(0);
        st->underglow_style.hue = c.h;
        st->underglow_style.saturation = c.s;
        st->underglow_effects = 4;
    }
#endif
#if IS_ENABLED(CONFIG_BT_DEVICE_NAME_DYNAMIC)
    strncpy(st->keyboard_name, bt_get_name(), sizeof(st->keyboard_name) - 1);
    st->keyboard_name_max_bytes = MIN(CONFIG_BT_DEVICE_NAME_MAX, sizeof(st->keyboard_name) - 1);
#endif
}

#if IS_ENABLED(CONFIG_BT_DEVICE_NAME_DYNAMIC) && IS_ENABLED(CONFIG_ZMK_BLE)
/* 1-16 bytes of UTF-8 without control characters (the USB name needs the same). */
static int set_name(const char *name) {
    size_t len = strlen(name);
    if (len < 1 || len > MIN(CONFIG_BT_DEVICE_NAME_MAX, 32)) return -EINVAL;
    for (size_t i = 0; i < len;) {
        uint8_t c = (uint8_t)name[i];
        int n = c < 0x80 ? 1 : (c & 0xE0) == 0xC0 ? 2 : (c & 0xF0) == 0xE0 ? 3 : (c & 0xF8) == 0xF0 ? 4 : 0;
        if (!n || i + n > len || (n == 1 && (c < 0x20 || c == 0x7F))) return -EINVAL;
        for (int k = 1; k < n; k++) if (((uint8_t)name[i + k] & 0xC0) != 0x80) return -EINVAL;
        i += n;
    }
    char copy[33];
    memcpy(copy, name, len + 1);
    return zmk_ble_set_device_name(copy); /* stored by Zephyr (bt/name) */
}
#endif

static void status(ryong_settings_Response *response, int rc) {
    response->which_response_type = ryong_settings_Response_status_tag;
    response->response_type.status.ok = false;
    response->response_type.status.error = (uint32_t)(rc < 0 ? -rc : (rc ? rc : EIO));
}

static bool handle(const zmk_custom_CallRequest *raw, pb_callback_t *encoded) {
    ryong_settings_Response *response = ZMK_RPC_CUSTOM_SUBSYSTEM_RESPONSE_BUFFER_ALLOCATE(ryong__settings, encoded);
    ryong_settings_Request request = ryong_settings_Request_init_zero;
    pb_istream_t stream = pb_istream_from_buffer(raw->payload.bytes, raw->payload.size);
    if (!pb_decode(&stream, ryong_settings_Request_fields, &request)) {
        status(response, -EINVAL);
        return true;
    }
    int rc = 0;
    switch (request.which_request_type) {
    case ryong_settings_Request_get_state_tag:
        break;
    case ryong_settings_Request_set_tag: {
        const ryong_settings_Settings *p = &request.request_type.set;
        struct ry_settings s;
        memset(&s, 0, sizeof(s));
        s.sleep_enabled = p->sleep_enabled;
        s.sleep_minutes = p->sleep_minutes > 0xffff ? 0 : (uint16_t)p->sleep_minutes;
        rc = from_pb(&p->backlight, p->has_backlight, &s.backlight);
        if (!rc) rc = from_pb(&p->underglow, p->has_underglow, &s.underglow);
        if (p->has_bt_indicator) {
            if (p->bt_indicator.brightness < 1 || p->bt_indicator.brightness > 100) rc = rc ? rc : -EINVAL;
            s.indicator.use = p->bt_indicator.use;
            s.indicator.brightness = (uint8_t)MIN(p->bt_indicator.brightness, 100);
            s.indicator.hidden = (uint8_t)((p->bt_indicator.hide_connected ? RY_RS_IND_CONNECTED : 0) |
                                           (p->bt_indicator.hide_waiting ? RY_RS_IND_WAITING : 0) |
                                           (p->bt_indicator.hide_pairing ? RY_RS_IND_PAIRING : 0) |
                                           (p->bt_indicator.hide_cleared ? RY_RS_IND_CLEARED : 0));
        } else {
            struct ry_settings now; /* an older page: keep what is stored */
            ry_rs_get(&now);
            s.indicator = now.indicator;
        }
        if (!rc) rc = ry_rs_set(&s);
        break;
    }
    case ryong_settings_Request_ble_update_tag:
#if IS_ENABLED(CONFIG_RYONG_BLE_DFU_ENTRY)
        rc = ry_rs_enter_ble_dfu();
#else
        rc = -ENOTSUP;
#endif
        break;
    case ryong_settings_Request_set_name_tag:
#if IS_ENABLED(CONFIG_BT_DEVICE_NAME_DYNAMIC) && IS_ENABLED(CONFIG_ZMK_BLE)
        rc = set_name(request.request_type.set_name.name);
#else
        rc = -ENOTSUP;
#endif
        break;
    case ryong_settings_Request_set_underglow_style_tag: {
#if IS_ENABLED(CONFIG_ZMK_RGB_UNDERGLOW)
        const ryong_settings_UnderglowStyle *u = &request.request_type.set_underglow_style;
        if (u->effect > 3 || u->hue > 359 || u->saturation > 100) {
            rc = -EINVAL;
            break;
        }
        struct zmk_led_hsb c = zmk_rgb_underglow_calc_hue(0); /* keeps the brightness */
        c.h = (uint16_t)u->hue;
        c.s = (uint8_t)u->saturation;
        rc = zmk_rgb_underglow_set_hsb(c);
        /* select_effect also stores the whole underglow state, the colour included */
        if (!rc) rc = zmk_rgb_underglow_select_effect((int)u->effect);
#else
        rc = -ENOTSUP;
#endif
        break;
    }
    case ryong_settings_Request_power_tag:
        rc = ry_rs_power(request.request_type.power.which, request.request_type.power.on);
        break;
    default:
        rc = -ENOTSUP;
    }
    if (rc) status(response, rc);
    else fill_state(response);
    return true;
}
