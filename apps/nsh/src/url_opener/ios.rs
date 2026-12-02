use super::NativeOpenUrlResult;
use block2::RcBlock;
use dispatch2::DispatchQueue;
use objc2::{
    MainThreadMarker, msg_send,
    rc::Retained,
    runtime::{AnyObject, Bool},
};
use objc2_foundation::NSString;
use std::sync::Mutex;
use tokio::sync::oneshot;

#[link(name = "UIKit", kind = "framework")]
unsafe extern "C" {}

pub async fn open(url: String) -> NativeOpenUrlResult {
    let (tx, rx) = oneshot::channel();
    let run = move || open_on_main(&url, tx);
    if MainThreadMarker::new().is_some() {
        run();
    } else {
        // Engine calls must never dispatch_sync to the main queue: reload joins the engine there.
        DispatchQueue::main().exec_async(run);
    }
    match rx.await {
        Ok(result) => result,
        Err(_) => NativeOpenUrlResult::err(
            "deezer.open",
            "ERR_OPEN_CANCELLED",
            "UIApplication.open completion handler dropped before firing",
        ),
    }
}

fn open_on_main(url: &str, tx: oneshot::Sender<NativeOpenUrlResult>) {
    unsafe {
        let url_string = NSString::from_str(url);
        let ns_url: Option<Retained<AnyObject>> =
            msg_send![objc2::class!(NSURL), URLWithString: &*url_string];
        let Some(ns_url) = ns_url else {
            let _ = tx.send(NativeOpenUrlResult::err(
                "deezer.open.url",
                "ERR_INVALID_URL",
                "URLWithString returned nil",
            ));
            return;
        };
        let options: Retained<AnyObject> = msg_send![objc2::class!(NSDictionary), dictionary];
        let app: Retained<AnyObject> =
            msg_send![objc2::class!(UIApplication), sharedApplication];
        let sender = Mutex::new(Some(tx));
        let completion = RcBlock::new(move |opened: Bool| {
            let tx = sender.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some(tx) = tx {
                let result = if opened.as_bool() {
                    NativeOpenUrlResult::ok()
                } else {
                    NativeOpenUrlResult::err(
                        "deezer.open",
                        "ERR_OPEN_REJECTED",
                        "UIApplication.open completion returned false",
                    )
                };
                let _ = tx.send(result);
            }
        });
        let _: () = msg_send![&app,
            openURL: &*ns_url,
            options: &*options,
            completionHandler: &*completion
        ];
    }
}
