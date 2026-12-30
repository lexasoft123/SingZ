//! Melody's semitone rows use the same normalized geometry as the source grid.
use super::*;

impl TrainingScreen {
    fn melody_grid_label(&self, id: String, text: String, size: f32) -> Stateful<Div> {
        self.probe(
            id.clone(),
            Self::text(text, size, DIM).line_height(px(size)).id(id),
        )
    }

    pub(super) fn melody_grid(
        &self,
        grid: &MelodyGrid,
        run: &Snapshot,
        width: f32,
    ) -> Stateful<Div> {
        let scale = width / 568.;
        let note_label_size = (11. * scale).max(9.);
        let interval_label_size = (12. * scale).max(9.);
        let interval_label_width = (30. * scale).max(24.);
        let x = |v: f64| (48. + v as f32 * 500.) * scale;
        let y = |v: f64| (42. + v as f32 * 180.) * scale;
        let matched = run.target + usize::from(run.target_locked);
        let connectors = grid
            .notes
            .windows(2)
            .map(|notes| {
                let from = point(x(notes[0].x), y(notes[0].y));
                let to = point(x(notes[1].x), y(notes[1].y));
                let dx = to.x - from.x;
                let dy = to.y - from.y;
                let inset = (12. * scale / dx.hypot(dy)).min(0.5);
                (
                    point(px(from.x + dx * inset), px(from.y + dy * inset)),
                    point(px(to.x - dx * inset), px(to.y - dy * inset)),
                )
            })
            .collect::<Vec<_>>();
        let guides = grid.notes.iter().map(|note| x(note.x)).collect::<Vec<_>>();
        self.probe(
            "training-melody-grid",
            div()
                .id("training-melody-grid")
                .accessibility_id("training-melody-grid")
                .role(gpui_kit::accesskit::Role::Figure)
                .aria_label(t("training.exercise.melody.label"))
                .w(px(width))
                .my(px(8.))
                .flex_none()
                .child(
                    div()
                        .relative()
                        .h(px(250. * scale))
                        .children(grid.rows.iter().map(|row| {
                            let id = format!("training-melody-row-{}", row.midi);
                            self.probe(id.clone(), div().id(id))
                                .absolute()
                                .top(px(y(row.y)))
                                .left(px(x(0.)))
                                .w(px(500. * scale))
                                .h(px(scale))
                                .bg(rgba(if row.label.is_some() {
                                    0xffffff29
                                } else {
                                    0xffffff12
                                }))
                        }))
                        .children(grid.rows.iter().filter_map(|row| {
                            let label = row.label.as_ref()?;
                            Some(
                                self.melody_grid_label(
                                    format!("training-melody-row-label-{}", row.midi),
                                    label.clone(),
                                    note_label_size,
                                )
                                .absolute()
                                .right(px(width - 40. * scale))
                                .top(px(y(row.y) - note_label_size / 2.)),
                            )
                        }))
                        .child(
                            canvas(
                                |bounds, _, _| bounds,
                                move |_, bounds, w, _| {
                                    let mut path = PathBuilder::stroke(px(scale));
                                    for x in guides {
                                        for top in (36..230).step_by(8) {
                                            path.move_to(
                                                bounds.origin
                                                    + point(px(x), px(top as f32 * scale)),
                                            );
                                            path.line_to(
                                                bounds.origin
                                                    + point(px(x), px((top + 3) as f32 * scale)),
                                            );
                                        }
                                    }
                                    if let Ok(path) = path.build() {
                                        w.paint_path(path, rgba(0xffffff12));
                                    }
                                    let mut path = PathBuilder::stroke(px(2. * scale));
                                    for (start, end) in connectors {
                                        path.move_to(bounds.origin + start);
                                        path.line_to(bounds.origin + end);
                                    }
                                    if let Ok(path) = path.build() {
                                        w.paint_path(path, rgba(0xffb12d4d));
                                    }
                                },
                            )
                            .absolute()
                            .inset_0(),
                        )
                        .children(grid.notes.iter().enumerate().map(|(index, note)| {
                            let cx = x(note.x);
                            let cy = y(note.y);
                            let done = index < matched;
                            let active = index == run.target && !done;
                            let dot_id = format!("training-melody-dot-{index}");
                            div()
                                .when(active, |d| {
                                    d.child(
                                        self.probe(
                                            "training-melody-current-ring",
                                            div().id("training-melody-current-ring"),
                                        )
                                        .absolute()
                                        .left(px(cx - 18. * scale))
                                        .top(px(cy - 18. * scale))
                                        .size(px(36. * scale))
                                        .rounded_full()
                                        .border_2()
                                        .border_color(rgb(0xffb12d)),
                                    )
                                })
                                .child(
                                    self.probe(dot_id.clone(), div().id(dot_id))
                                        .absolute()
                                        .left(px(cx - 12. * scale))
                                        .top(px(cy - 12. * scale))
                                        .size(px(24. * scale))
                                        .rounded_full()
                                        .border_2()
                                        .bg(rgb(if done { 0xffce45 } else { 0x352c25 }))
                                        .border_color(rgb(if done { 0xffce45 } else { 0x9e8d7c }))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .when(done, |d| {
                                            d.child(Self::text("✓", 12. * scale, 0x241800))
                                        }),
                                )
                                .child(
                                    self.melody_grid_label(
                                        format!("training-melody-note-label-{index}"),
                                        (index + 1).to_string(),
                                        note_label_size,
                                    )
                                    .absolute()
                                    .left(px(cx - 15. * scale))
                                    .top(px(248. * scale - note_label_size))
                                    .w(px(30. * scale))
                                    .text_center(),
                                )
                                .children(note.interval.map(|interval| {
                                    let mid = (cx + x(grid.notes[index - 1].x)) / 2.;
                                    let sign = if interval > 0 { '+' } else { '−' };
                                    self.melody_grid_label(
                                        format!("training-melody-interval-label-{index}"),
                                        format!("{sign}{}", interval.abs()),
                                        interval_label_size,
                                    )
                                    .absolute()
                                    .left(px(mid - interval_label_width / 2.))
                                    .top(px(15.5 * scale - interval_label_size / 2.))
                                    .w(px(interval_label_width))
                                    .text_center()
                                }))
                        })),
                )
                // Chromium's inline SVG leaves a 4px descent before figcaption.
                .child(Self::text(t("training.melody.gridCaption"), 12., DIM)
                    .line_height(px(15.)).pt(px(4.)).text_center()),
        )
    }
}
