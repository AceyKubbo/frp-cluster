pub fn routes() -> Vec<(&'static str, &'static str, crate::api::HandlerFn)> {
    vec![("GET", "/audit", crate::api::boxed_handler(super::users::list_audit))]
}
