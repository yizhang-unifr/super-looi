//! App-owned native URL opener for custom app schemes without modifying `nsh.json` allowlists.
use nsh_core::prelude::*;

#[cfg(target_os = "ios")]
mod ios;

/// Structured native URL-open failure preserved across the JS boundary.
#[derive(Clone, Debug, PartialEq, Eq, JsObject)]
pub struct OpenUrlFailure {
    pub stage: String,
    pub code: String,
    pub reason: String,
}

/// Result returned by `UrlOpener.open`.
#[derive(Clone, Debug, PartialEq, Eq, JsObject)]
pub struct NativeOpenUrlResult {
    pub opened: bool,
    #[prop(skip_none)]
    pub failure: Option<OpenUrlFailure>,
}

impl NativeOpenUrlResult {
    #[cfg_attr(not(target_os = "ios"), allow(dead_code))]
    pub(crate) fn ok() -> Self {
        Self {
            opened: true,
            failure: None,
        }
    }

    pub(crate) fn err(stage: &str, code: &str, reason: &str) -> Self {
        Self {
            opened: false,
            failure: Some(OpenUrlFailure {
                stage: stage.to_owned(),
                code: code.to_owned(),
                reason: reason.to_owned(),
            }),
        }
    }
}

/// Opens external app URLs via UIKit on iOS; reports unavailable on other hosts.
#[class]
pub struct UrlOpener {}

#[class]
impl UrlOpener {
    /// Construct a stateless native URL opener.
    pub fn new() -> Self {
        Self {}
    }

    /// Asynchronously hand a URL to the OS without blocking the JS engine thread.
    pub async fn open(this: Instance<Self>, url: String) -> NativeOpenUrlResult {
        let _ = this;
        open_platform(url).await
    }
}

#[cfg(target_os = "ios")]
async fn open_platform(url: String) -> NativeOpenUrlResult {
    ios::open(url).await
}

#[cfg(not(target_os = "ios"))]
async fn open_platform(_url: String) -> NativeOpenUrlResult {
    NativeOpenUrlResult::err(
        "deezer.open.host",
        "ERR_URL_OPEN_UNAVAILABLE",
        "URL open is not implemented on this host",
    )
}

#[cfg(all(test, not(target_os = "ios")))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn non_ios_host_reports_unavailable() {
        let result = open_platform("deezer://www.deezer.com/track/3135556?autoplay=true".into()).await;
        assert_eq!(result.opened, false);
        assert_eq!(
            result.failure,
            Some(OpenUrlFailure {
                stage: "deezer.open.host".into(),
                code: "ERR_URL_OPEN_UNAVAILABLE".into(),
                reason: "URL open is not implemented on this host".into(),
            })
        );
    }
}
