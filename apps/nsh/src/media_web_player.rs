//! Generic native hidden WebView media player + shared-cookie login sheet host.
//! Contains zero service-specific logic; optional plugins (e.g. youtube-music)
//! load their own player HTML/JS and login URLs through `media.web_player`.

use nsh_core::prelude::*;
use std::sync::atomic::{AtomicBool, Ordering};

static AUDIO_DUCKED: AtomicBool = AtomicBool::new(false);

/// Returns whether native background media ducking (`AVAudioSessionCategoryOptionDuckOthers`) is active.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub(crate) fn is_audio_ducked() -> bool {
    AUDIO_DUCKED.load(Ordering::Relaxed)
}

#[cfg(target_os = "ios")]
mod ios_ffi {
    use std::ffi::{CStr, CString};
    use std::os::raw::c_char;

    unsafe extern "C" {
        fn looi_media_web_player_load_html(html_utf8: *const c_char, base_url_utf8: *const c_char);
        fn looi_media_web_player_eval_js(script_utf8: *const c_char);
        fn looi_media_web_player_stop();
        fn looi_media_web_player_set_ducked(ducked: i32);
        fn looi_media_web_player_open_login(url_utf8: *const c_char, title_utf8: *const c_char);
        fn looi_media_web_player_close_login();
        fn looi_media_web_player_is_login_open() -> i32;
        fn looi_media_web_player_drain_events_json() -> *mut c_char;
        fn looi_media_web_player_free_string(ptr: *mut c_char);
    }

    pub fn load_html(html: &str, base_url: &str) -> Result<(), String> {
        let html_c =
            CString::new(html).map_err(|_| "HTML contains interior NUL byte".to_string())?;
        let base_c = CString::new(base_url)
            .map_err(|_| "Base URL contains interior NUL byte".to_string())?;
        unsafe { looi_media_web_player_load_html(html_c.as_ptr(), base_c.as_ptr()) };
        Ok(())
    }

    pub fn eval_js(script: &str) -> Result<(), String> {
        let script_c =
            CString::new(script).map_err(|_| "Script contains interior NUL byte".to_string())?;
        unsafe { looi_media_web_player_eval_js(script_c.as_ptr()) };
        Ok(())
    }

    pub fn stop() {
        unsafe { looi_media_web_player_stop() };
    }

    pub fn set_ducked(ducked: bool) {
        unsafe { looi_media_web_player_set_ducked(if ducked { 1 } else { 0 }) };
    }

    pub fn open_login(url: &str, title: &str) -> Result<(), String> {
        let url_c = CString::new(url).map_err(|_| "URL contains interior NUL byte".to_string())?;
        let title_c =
            CString::new(title).map_err(|_| "Title contains interior NUL byte".to_string())?;
        unsafe { looi_media_web_player_open_login(url_c.as_ptr(), title_c.as_ptr()) };
        Ok(())
    }

    pub fn close_login() {
        unsafe { looi_media_web_player_close_login() };
    }

    pub fn is_login_open() -> bool {
        unsafe { looi_media_web_player_is_login_open() != 0 }
    }

    pub fn drain_events_json() -> String {
        unsafe {
            let ptr = looi_media_web_player_drain_events_json();
            if ptr.is_null() {
                return "[]".to_string();
            }
            let text = CStr::from_ptr(ptr).to_string_lossy().into_owned();
            looi_media_web_player_free_string(ptr);
            text
        }
    }
}

#[class]
pub struct MediaWebPlayerHost {}

#[class]
impl MediaWebPlayerHost {
    pub fn new() -> Self {
        Self {}
    }

    pub fn supported(&self) -> bool {
        cfg!(target_os = "ios")
    }

    pub fn load_html(&self, html: String, base_url: String) -> Result<bool, String> {
        #[cfg(target_os = "ios")]
        {
            ios_ffi::load_html(&html, &base_url)?;
            Ok(true)
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = (html, base_url);
            Err(
                "ERR_MEDIA_WEB_PLAYER_UNSUPPORTED_HOST: MediaWebPlayerHost is only available on iOS"
                    .to_string(),
            )
        }
    }

    pub fn eval_js(&self, script: String) -> Result<bool, String> {
        #[cfg(target_os = "ios")]
        {
            ios_ffi::eval_js(&script)?;
            Ok(true)
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = script;
            Err(
                "ERR_MEDIA_WEB_PLAYER_UNSUPPORTED_HOST: MediaWebPlayerHost is only available on iOS"
                    .to_string(),
            )
        }
    }

    pub fn stop(&self) -> bool {
        AUDIO_DUCKED.store(false, Ordering::Relaxed);
        #[cfg(target_os = "ios")]
        {
            ios_ffi::stop();
            true
        }
        #[cfg(not(target_os = "ios"))]
        {
            false
        }
    }

    pub fn set_ducked(&self, ducked: bool) -> bool {
        AUDIO_DUCKED.store(ducked, Ordering::Relaxed);
        #[cfg(target_os = "ios")]
        {
            ios_ffi::set_ducked(ducked);
            true
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = ducked;
            false
        }
    }

    pub fn open_login(&self, url: String, title: Option<String>) -> Result<bool, String> {
        #[cfg(target_os = "ios")]
        {
            ios_ffi::open_login(&url, title.as_deref().unwrap_or(""))?;
            Ok(true)
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = (url, title);
            Err(
                "ERR_MEDIA_WEB_PLAYER_UNSUPPORTED_HOST: MediaWebPlayerHost is only available on iOS"
                    .to_string(),
            )
        }
    }

    pub fn close_login(&self) -> bool {
        #[cfg(target_os = "ios")]
        {
            ios_ffi::close_login();
            true
        }
        #[cfg(not(target_os = "ios"))]
        {
            false
        }
    }

    pub fn is_login_open(&self) -> bool {
        #[cfg(target_os = "ios")]
        {
            ios_ffi::is_login_open()
        }
        #[cfg(not(target_os = "ios"))]
        {
            false
        }
    }

    pub fn drain_events_json(&self) -> String {
        #[cfg(target_os = "ios")]
        {
            ios_ffi::drain_events_json()
        }
        #[cfg(not(target_os = "ios"))]
        {
            "[]".to_string()
        }
    }
}
