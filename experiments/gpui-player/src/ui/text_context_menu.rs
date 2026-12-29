use gpui_kit::{
    base::TextSelection,
    component::{
        input::{
            Copy, Cut, InputContextMenuCapabilities, InputState, Paste,
            set_default_input_context_menu,
        },
        native_menu::NativeMenu,
    },
    *,
};

#[derive(Action, Clone, PartialEq)]
#[action(namespace = singz_text_menu, no_json)]
struct CopySelection(String);

// On Linux the drawn menu temporarily takes focus so it can be navigated with
// the keyboard. The input still owns the edit until the menu closes.
pub(super) fn owns_edit_focus(input: &InputState, window: &Window, cx: &App) -> bool {
    !input.focus_handle(cx).is_focused(window) && input.has_selection_focus(window, cx)
}

pub(super) fn install(cx: &mut App) {
    set_default_input_context_menu(
        |capabilities, cx| {
            let clipboard_has_text = capabilities.is_editable()
                && cx
                    .read_from_clipboard()
                    .and_then(|item| item.text())
                    .is_some_and(|text| !text.is_empty());
            native_menu(input_menu(capabilities, clipboard_has_text), cx)
        },
        cx,
    );
    cx.on_action(|action: &CopySelection, cx| {
        cx.write_to_clipboard(ClipboardItem::new_string(action.0.clone()));
    });
}

fn input_menu(capabilities: InputContextMenuCapabilities, clipboard_has_text: bool) -> Menu {
    use crate::i18n::t;
    let copyable = capabilities.is_copyable() && !capabilities.is_disabled();
    let copy = MenuItem::action(t("library.logPanel.copy"), Copy).disabled(!copyable);
    let items = if capabilities.is_editable() {
        vec![
            MenuItem::action(t("app.edit.cut"), Cut).disabled(!copyable),
            copy,
            MenuItem::action(t("app.edit.paste"), Paste).disabled(!clipboard_has_text),
        ]
    } else if copyable {
        vec![copy]
    } else {
        vec![]
    };
    Menu::new("").items(items)
}

fn selected_text_menu(selection: String) -> Option<Menu> {
    (!selection.trim().is_empty()).then(|| {
        Menu::new("").items([MenuItem::action(
            crate::i18n::t("library.logPanel.copy"),
            CopySelection(selection),
        )])
    })
}

fn native_menu(menu: Menu, _cx: &App) -> NativeMenu {
    #[cfg(feature = "ui-tests")]
    if let Some(capture) = _cx.try_global::<MenuCapture>() {
        capture.0.borrow_mut().push(menu);
        return NativeMenu::new();
    }
    menu.into()
}

#[cfg(feature = "ui-tests")]
#[derive(Default)]
pub(super) struct MenuCapture(std::cell::RefCell<Vec<Menu>>);

#[cfg(feature = "ui-tests")]
impl Global for MenuCapture {}

#[cfg(feature = "ui-tests")]
impl MenuCapture {
    pub fn take(cx: &App) -> Vec<Menu> {
        std::mem::take(&mut *cx.global::<Self>().0.borrow_mut())
    }
}

#[cfg(feature = "ui-tests")]
pub(super) fn check_copy_selection(menu: &Menu, selection: &str) -> anyhow::Result<()> {
    let [
        MenuItem::Action {
            name,
            action,
            disabled: false,
            ..
        },
    ] = menu.items.as_slice()
    else {
        anyhow::bail!("Expected a single enabled Copy item");
    };
    anyhow::ensure!(name.as_str() == crate::i18n::t("library.logPanel.copy"), "Unexpected log context item: {name}");
    let copy = action.as_ref().as_any().downcast_ref::<CopySelection>()
        .ok_or_else(|| anyhow::anyhow!("Unexpected log context action: {}", action.name()))?;
    anyhow::ensure!(copy.0 == selection, "Copy action retained {:?} instead of {selection:?}", copy.0);
    Ok(())
}

pub(super) fn open_selection_menu(event: &MouseDownEvent, window: &mut Window, cx: &mut App) {
    if TextSelection::is_selectable_at(event.position, window, cx) {
        if let Some(menu) = selected_text_menu(TextSelection::selected_text(window, cx)) {
            native_menu(menu, cx).show(event.position, window, cx);
            cx.stop_propagation();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Copy, CopySelection, Cut, InputContextMenuCapabilities, Menu, MenuItem, Paste, input_menu,
        selected_text_menu,
    };
    use gpui_kit::Action as _;

    fn actions(menu: Menu) -> Vec<(String, bool)> {
        menu.items
            .into_iter()
            .map(|item| match item {
                MenuItem::Action {
                    action, disabled, ..
                } => (action.name().to_owned(), disabled),
                _ => panic!("Unexpected context-menu item type"),
            })
            .collect()
    }

    #[test]
    fn edit_menu_offers_only_applicable_context_actions() {
        let editable = InputContextMenuCapabilities::new();
        let selected = editable.selection(true);
        let cut = Cut.name().to_owned();
        let copy = Copy.name().to_owned();
        let paste = Paste.name().to_owned();
        assert_eq!(
            actions(input_menu(editable, false)),
            [
                (cut.clone(), true),
                (copy.clone(), true),
                (paste.clone(), true)
            ]
        );
        assert_eq!(
            actions(input_menu(selected, true)),
            [
                (cut.clone(), false),
                (copy.clone(), false),
                (paste.clone(), false)
            ]
        );
        assert_eq!(
            actions(input_menu(selected.masked(true), true)),
            [(cut, true), (copy.clone(), true), (paste, false)]
        );
        assert_eq!(
            actions(input_menu(selected.readonly(true), true)),
            [(copy, false)]
        );
        assert!(actions(input_menu(selected.disabled(true), true)).is_empty());
    }

    #[test]
    fn selected_log_text_offers_copy_of_the_selection_only() {
        assert!(selected_text_menu(" \n\t".into()).is_none());
        let menu = selected_text_menu("one line\n".into()).unwrap();
        assert_eq!(menu.items.len(), 1);
        let MenuItem::Action {
            action,
            disabled: false,
            ..
        } = &menu.items[0]
        else {
            panic!("Selected text should have an enabled Copy action");
        };
        assert_eq!(
            action
                .as_ref()
                .as_any()
                .downcast_ref::<CopySelection>()
                .map(|copy| copy.0.as_str()),
            Some("one line\n")
        );
    }
}
