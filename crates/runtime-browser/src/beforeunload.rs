use std::cell::RefCell;

use syntaxis_module_files::FilesBeforeUnloadPort;
use wasm_bindgen::{JsCast, closure::Closure};

thread_local! {
    static BEFORE_UNLOAD_HANDLER: RefCell<Option<Closure<dyn FnMut(web_sys::BeforeUnloadEvent)>>> = RefCell::new(None);
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct BrowserFilesBeforeUnload;

impl FilesBeforeUnloadPort for BrowserFilesBeforeUnload {
    fn set_dirty(&self, dirty: bool) {
        let Some(window) = web_sys::window() else {
            return;
        };
        BEFORE_UNLOAD_HANDLER.with_borrow_mut(|handler| {
            if dirty && handler.is_none() {
                let callback = Closure::wrap(Box::new(|event: web_sys::BeforeUnloadEvent| {
                    event.prevent_default();
                    event.set_return_value(" ");
                })
                    as Box<dyn FnMut(web_sys::BeforeUnloadEvent)>);
                if window
                    .add_event_listener_with_callback(
                        "beforeunload",
                        callback.as_ref().unchecked_ref(),
                    )
                    .is_ok()
                {
                    *handler = Some(callback);
                }
            } else if !dirty && let Some(callback) = handler.take() {
                let _ = window.remove_event_listener_with_callback(
                    "beforeunload",
                    callback.as_ref().unchecked_ref(),
                );
            }
        });
    }
}
