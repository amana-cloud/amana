//! Where everything goes: a tree of boxes styled as in CSS (flexbox, grid),
//! laid out by Taffy, in logical pixels. Text leaves measure themselves.
//!
//! Taffy keeps each node's last layout and redoes only what a change
//! touched: a new style, new children or new text marks the node and its
//! ancestors, and the next `compute` lays out those alone.

use glyphon::{Buffer, FontSystem};
use taffy::{AvailableSpace, NodeId, Size, Style, TaffyTree};

use super::text::{Text, TextStyle};

pub type Node = NodeId;

/// A rectangle in logical pixels, from the window's top left corner.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// What a leaf holds besides its box.
enum Content {
    Text(Text),
}

/// The layout tree. A node id that is not of this tree is a bug: methods
/// given one panic.
pub struct Layout {
    tree: TaffyTree<Content>,
}

impl Default for Layout {
    fn default() -> Self {
        Self::new()
    }
}

impl Layout {
    pub fn new() -> Self {
        Self { tree: TaffyTree::new() }
    }

    /// A box holding `children`, in order.
    pub fn node(&mut self, style: Style, children: &[Node]) -> Node {
        self.tree.new_with_children(style, children).expect("children of this layout")
    }

    /// A box sized by its text.
    pub fn text(&mut self, fonts: &mut FontSystem, content: &str, text_style: TextStyle, style: Style) -> Node {
        let text = Text::new(fonts, content, text_style);
        self.tree.new_leaf_with_context(style, Content::Text(text)).expect("a new leaf")
    }

    pub fn set_style(&mut self, node: Node, style: Style) {
        self.tree.set_style(node, style).expect("a node of this layout");
    }

    pub fn set_children(&mut self, node: Node, children: &[Node]) {
        self.tree.set_children(node, children).expect("nodes of this layout");
    }

    /// Changes a text leaf's text; does nothing to another node.
    pub fn set_text(&mut self, node: Node, content: &str, text_style: TextStyle) {
        if let Some(Content::Text(text)) = self.tree.get_node_context_mut(node) {
            text.set(content, text_style);
            self.tree.mark_dirty(node).expect("a node of this layout");
        }
    }

    /// Removes a node and its descendants.
    pub fn remove(&mut self, node: Node) {
        for child in self.tree.children(node).expect("a node of this layout") {
            self.remove(child);
        }
        self.tree.remove(node).expect("a node of this layout");
    }

    /// Lays `root` out in a window of `width` by `height`, then each text at
    /// the width it was given, ready to draw.
    pub fn compute(&mut self, root: Node, width: f32, height: f32, fonts: &mut FontSystem) {
        let available = Size { width: AvailableSpace::Definite(width), height: AvailableSpace::Definite(height) };
        self.tree
            .compute_layout_with_measure(root, available, |inputs, _, content, style| {
                taffy::compute_leaf_layout(
                    inputs,
                    style,
                    |_, _| 0.0,
                    |known, available| match content {
                        Some(Content::Text(text)) => text.measure(fonts, known, available),
                        None => Size::ZERO,
                    },
                )
            })
            .expect("a node of this layout");
        // A text's last measure may have been for another width than the
        // one it got: wrap it again to its own.
        self.settle_texts(root, fonts);
    }

    fn settle_texts(&mut self, node: Node, fonts: &mut FontSystem) {
        let layout = *self.tree.layout(node).expect("a node of this layout");
        if let Some(Content::Text(text)) = self.tree.get_node_context_mut(node) {
            text.wrap(fonts, Some(layout.content_box_width()));
        }
        for child in self.tree.children(node).expect("a node of this layout") {
            self.settle_texts(child, fonts);
        }
    }

    /// Where `node`'s border box is in the window, as last computed.
    pub fn rect(&self, node: Node) -> Rect {
        let layout = self.tree.layout(node).expect("a node of this layout");
        let (mut x, mut y) = (layout.location.x, layout.location.y);
        let mut at = node;
        while let Some(parent) = self.tree.parent(at) {
            let location = self.tree.layout(parent).expect("a node of this layout").location;
            x += location.x;
            y += location.y;
            at = parent;
        }
        Rect { x, y, width: layout.size.width, height: layout.size.height }
    }

    /// Where `node`'s content goes, its padding and border taken off.
    pub fn content_rect(&self, node: Node) -> Rect {
        let rect = self.rect(node);
        let layout = self.tree.layout(node).expect("a node of this layout");
        let (left, top) = (layout.padding.left + layout.border.left, layout.padding.top + layout.border.top);
        Rect {
            x: rect.x + left,
            y: rect.y + top,
            width: layout.content_box_width(),
            height: layout.content_box_height(),
        }
    }

    /// A text leaf's text, wrapped to its box, to draw; none for another node.
    pub fn text_buffer(&self, node: Node) -> Option<&Buffer> {
        match self.tree.get_node_context(node) {
            Some(Content::Text(text)) => Some(text.buffer()),
            None => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use taffy::prelude::{auto, fr, length, percent};
    use taffy::{Display, FlexDirection, Rect as Sides, Size, Style};

    use super::{Layout, Rect};
    use crate::ui::text::{TextStyle, shipped_fonts};

    fn fixed(width: f32) -> Style {
        Style { size: Size { width: length(width), height: percent(1.0) }, flex_shrink: 0.0, ..Style::default() }
    }

    fn grow() -> Style {
        Style { flex_grow: 1.0, min_size: Size { width: length(0.0), height: auto() }, ..Style::default() }
    }

    fn rect(x: f32, y: f32, width: f32, height: f32) -> Rect {
        Rect { x, y, width, height }
    }

    #[test]
    fn lays_out_the_app_s_columns() {
        let mut fonts = shipped_fonts();
        let mut layout = Layout::new();
        let rail = layout.node(fixed(56.0), &[]);
        let sidebar = layout.node(fixed(240.0), &[]);
        let content = layout.node(grow(), &[]);
        let root = layout.node(
            Style { size: Size { width: percent(1.0), height: percent(1.0) }, ..Style::default() },
            &[rail, sidebar, content],
        );

        layout.compute(root, 1200.0, 800.0, &mut fonts);
        assert_eq!(layout.rect(rail), rect(0.0, 0.0, 56.0, 800.0));
        assert_eq!(layout.rect(sidebar), rect(56.0, 0.0, 240.0, 800.0));
        assert_eq!(layout.rect(content), rect(296.0, 0.0, 904.0, 800.0));

        // A smaller window narrows the content alone.
        layout.compute(root, 900.0, 600.0, &mut fonts);
        assert_eq!(layout.rect(content), rect(296.0, 0.0, 604.0, 600.0));
    }

    #[test]
    fn places_nested_boxes_in_the_window() {
        let mut fonts = shipped_fonts();
        let mut layout = Layout::new();
        let header = layout.node(Style { size: Size { width: auto(), height: length(48.0) }, ..Style::default() }, &[]);
        let body = layout.node(Style { flex_grow: 1.0, ..Style::default() }, &[]);
        let column = layout.node(
            Style {
                flex_direction: FlexDirection::Column,
                padding: Sides { left: length(16.0), right: length(16.0), top: length(8.0), bottom: length(8.0) },
                flex_grow: 1.0,
                ..Style::default()
            },
            &[header, body],
        );
        let side = layout.node(fixed(100.0), &[]);
        let root = layout.node(
            Style { size: Size { width: percent(1.0), height: percent(1.0) }, ..Style::default() },
            &[side, column],
        );

        layout.compute(root, 600.0, 400.0, &mut fonts);
        assert_eq!(layout.rect(header), rect(116.0, 8.0, 468.0, 48.0));
        assert_eq!(layout.rect(body), rect(116.0, 56.0, 468.0, 336.0));
        assert_eq!(layout.content_rect(column), rect(116.0, 8.0, 468.0, 384.0));
    }

    #[test]
    fn lays_out_a_grid() {
        let mut fonts = shipped_fonts();
        let mut layout = Layout::new();
        let cells: Vec<_> = (0..6).map(|_| layout.node(Style::default(), &[])).collect();
        let grid = layout.node(
            Style {
                display: Display::Grid,
                grid_template_columns: vec![fr(1.0), fr(1.0), fr(1.0)],
                grid_template_rows: vec![length(40.0), length(40.0)],
                gap: Size { width: length(10.0), height: length(10.0) },
                size: Size { width: length(320.0), height: auto() },
                ..Style::default()
            },
            &cells,
        );

        layout.compute(grid, 800.0, 600.0, &mut fonts);
        assert_eq!(layout.rect(cells[0]), rect(0.0, 0.0, 100.0, 40.0));
        assert_eq!(layout.rect(cells[2]), rect(220.0, 0.0, 100.0, 40.0));
        assert_eq!(layout.rect(cells[4]), rect(110.0, 50.0, 100.0, 40.0));
        assert_eq!(layout.rect(grid).height, 90.0);
    }

    #[test]
    fn wraps_text_to_its_box_and_grows_with_it() {
        let mut fonts = shipped_fonts();
        let mut layout = Layout::new();
        let short = "Bonjour";
        let label = layout.text(&mut fonts, short, TextStyle::BODY, Style::default());
        let below = layout.node(Style { size: Size { width: auto(), height: length(10.0) }, ..Style::default() }, &[]);
        let column = layout.node(
            Style {
                flex_direction: FlexDirection::Column,
                size: Size { width: length(160.0), height: auto() },
                ..Style::default()
            },
            &[label, below],
        );

        layout.compute(column, 800.0, 600.0, &mut fonts);
        assert_eq!(layout.rect(label).height, 21.0);
        assert_eq!(layout.rect(below).y, 21.0);

        // Longer text wraps within the column and pushes what follows down.
        let long = "Voici le point d'avancement après la visite de jeudi sur le chantier";
        layout.set_text(label, long, TextStyle::BODY);
        layout.compute(column, 800.0, 600.0, &mut fonts);
        let wrapped = layout.rect(label);
        assert_eq!(wrapped.width, 160.0);
        assert!(wrapped.height >= 63.0, "three lines at least: {}", wrapped.height);
        assert_eq!(layout.rect(below).y, wrapped.height);
        let buffer = layout.text_buffer(label).unwrap();
        assert!(buffer.layout_runs().all(|run| run.line_w <= 160.0));
        assert_eq!(buffer.layout_runs().count() as f32 * 21.0, wrapped.height);
    }

    #[test]
    fn sizes_a_row_to_its_text() {
        let mut fonts = shipped_fonts();
        let mut layout = Layout::new();
        let label = layout.text(&mut fonts, "Mail", TextStyle::BODY, Style::default());
        let button = layout.node(
            Style {
                padding: Sides { left: length(12.0), right: length(12.0), top: length(6.0), bottom: length(6.0) },
                align_self: Some(taffy::AlignSelf::FLEX_START),
                ..Style::default()
            },
            &[label],
        );
        let root = layout.node(Style { flex_direction: FlexDirection::Column, ..Style::default() }, &[button]);

        layout.compute(root, 800.0, 600.0, &mut fonts);
        let text = layout.rect(label);
        assert!(text.width > 20.0 && text.width < 40.0, "{}", text.width);
        assert_eq!(layout.rect(button), rect(0.0, 0.0, text.width + 24.0, 33.0));
        assert_eq!((text.x, text.y), (12.0, 6.0));
    }

    #[test]
    fn lays_out_again_only_what_changed() {
        let mut fonts = shipped_fonts();
        let mut layout = Layout::new();
        let first = layout.text(&mut fonts, "Boîte de réception", TextStyle::BODY, Style::default());
        let second = layout.text(&mut fonts, "Envoyés", TextStyle::BODY, Style::default());
        let column = layout.node(
            Style {
                flex_direction: FlexDirection::Column,
                size: Size { width: length(200.0), height: auto() },
                ..Style::default()
            },
            &[first, second],
        );
        layout.compute(column, 800.0, 600.0, &mut fonts);
        let layouts = |layout: &mut Layout, node| match layout.tree.get_node_context_mut(node) {
            Some(super::Content::Text(text)) => std::mem::take(&mut text.layouts),
            None => unreachable!(),
        };
        assert!(layouts(&mut layout, first) > 0);
        assert!(layouts(&mut layout, second) > 0);

        // Nothing changed: nothing is laid out again.
        layout.compute(column, 800.0, 600.0, &mut fonts);
        assert_eq!((layouts(&mut layout, first), layouts(&mut layout, second)), (0, 0));

        // One text changed: it alone is.
        layout.set_text(second, "Envoyés récemment", TextStyle::BODY);
        layout.compute(column, 800.0, 600.0, &mut fonts);
        assert_eq!(layouts(&mut layout, first), 0);
        assert!(layouts(&mut layout, second) > 0);
    }

    #[test]
    fn removes_a_subtree() {
        let mut fonts = shipped_fonts();
        let mut layout = Layout::new();
        let label = layout.text(&mut fonts, "Mail", TextStyle::BODY, Style::default());
        let first = layout.node(fixed(50.0), &[label]);
        let second = layout.node(fixed(70.0), &[]);
        let root = layout.node(Style::default(), &[first, second]);

        layout.remove(first);
        layout.compute(root, 800.0, 600.0, &mut fonts);
        assert_eq!(layout.rect(second).x, 0.0);
        assert!(layout.text_buffer(label).is_none());
    }
}
