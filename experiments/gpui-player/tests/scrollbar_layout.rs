use gpui_kit::{
    Context, InteractiveElement, IntoElement, ParentElement, Pixels, Render, ScrollHandle,
    StatefulInteractiveElement, Styled, TestAppContext, Window, div, px,
};

struct Scrollport {
    handle: ScrollHandle,
    padding: Pixels,
    content_height: Pixels,
    positioned_overflow: bool,
}

impl Render for Scrollport {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let mut port = div()
            .id("scrollport")
            .relative()
            .flex()
            .flex_col()
            .w(px(150.))
            .h(px(100.))
            .py(self.padding)
            .overflow_y_scroll()
            .track_scroll(&self.handle)
            .child(div().w_full().h(self.content_height).flex_none())
            .child(singz_uikit::production_scrollbar(&self.handle));
        if self.positioned_overflow {
            port = port.child(div().absolute().top(px(110.)).h(px(10.)).w(px(10.)));
        }
        port
    }
}

fn overflow(padding: f32, content_height: f32, positioned_overflow: bool) -> Pixels {
    let mut cx = TestAppContext::single();
    let handle = ScrollHandle::new();
    let render_handle = handle.clone();
    let (_, cx) = cx.add_window_view(move |_, _| Scrollport {
        handle: render_handle,
        padding: px(padding),
        content_height: px(content_height),
        positioned_overflow,
    });
    cx.update(|window, app| window.draw(app).clear(app));
    handle.max_offset().y
}

#[test]
fn inset_scrollbar_does_not_make_fitting_content_scroll() {
    // The lyrics list and export card use different amounts of padding.
    let extents = [
        overflow(2., 40., false),
        overflow(24., 52., false),
        overflow(24., 62., false),
    ];
    assert_eq!(extents, [px(0.), px(0.), px(10.)]);
    assert!(overflow(2., 40., true) > px(0.));
}
