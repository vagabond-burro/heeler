//! The working space: the primaries a photograph's scene-linear numbers
//! are in while the graph runs.
//!
//! It belongs to the photograph. The Source node holds it as the
//! `working_space` param, and a photograph whose Source says nothing is
//! in Rec. 709, as every photograph was before the param existed. The
//! executor reads it once from the graph and hands it to each operator
//! on an internal param of the same name, the way `depth_measured`
//! rides: a copy of the node, never the saved graph. A Rec. 709 render
//! is handed nothing, so its nodes, its cache keys and its numbers are
//! what they were.
//!
//! An operator asks `Space::of(node)` and takes from the answer whatever
//! of its math depends on the primaries: the luminance weights, and the
//! way to OkLab and to XYZ. Both spaces sit at a D65 white, so nothing
//! here adapts one.

use heeler_graph::{Graph, Node, ParamValue, PortKind};
use std::sync::OnceLock;

/// The Source node's param, and the internal one an operator reads.
pub const WORKING_SPACE_PARAM: &str = "working_space";
const SOURCE_TYPE: &str = "heeler.image_source";

pub type Matrix3 = [[f32; 3]; 3];
type Matrix64 = [[f64; 3]; 3];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Space {
    /// Rec. 709 primaries: the space of every photograph that names none.
    #[default]
    Rec709,
    /// Rec. 2020 primaries.
    Rec2020,
}

/// CIE xy of red, green and blue; the white of both is D65.
const XY_709: [[f64; 2]; 3] = [[0.64, 0.33], [0.30, 0.60], [0.15, 0.06]];
const XY_2020: [[f64; 2]; 3] = [[0.708, 0.292], [0.170, 0.797], [0.131, 0.046]];
const D65: [f64; 2] = [0.3127, 0.3290];

fn mul(a: Matrix64, b: Matrix64) -> Matrix64 {
    std::array::from_fn(|r| std::array::from_fn(|c| (0..3).map(|k| a[r][k] * b[k][c]).sum()))
}

fn invert(m: Matrix64) -> Matrix64 {
    let det = m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
        + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    let mut out = [[0.0; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            let (a, b) = ((i + 1) % 3, (i + 2) % 3);
            let (c, d) = ((j + 1) % 3, (j + 2) % 3);
            out[j][i] = (m[a][c] * m[b][d] - m[a][d] * m[b][c]) / det;
        }
    }
    out
}

/// RGB to XYZ from the chromaticities: the primaries as columns, each
/// scaled so that RGB 1, 1, 1 lands on the white.
fn rgb_to_xyz(xy: [[f64; 2]; 3]) -> Matrix64 {
    let col = |p: [f64; 2]| [p[0], p[1], 1.0 - p[0] - p[1]];
    let (r, g, b) = (col(xy[0]), col(xy[1]), col(xy[2]));
    let cols = [[r[0], g[0], b[0]], [r[1], g[1], b[1]], [r[2], g[2], b[2]]];
    let white = [D65[0] / D65[1], 1.0, (1.0 - D65[0] - D65[1]) / D65[1]];
    let inv = invert(cols);
    let s: [f64; 3] = std::array::from_fn(|i| (0..3).map(|k| inv[i][k] * white[k]).sum());
    std::array::from_fn(|i| std::array::from_fn(|j| cols[i][j] * s[j]))
}

struct Tables {
    to_xyz: [Matrix64; 2],
    from_xyz: [Matrix64; 2],
    wide_to_709: Matrix3,
    wide_from_709: Matrix3,
}

fn tables() -> &'static Tables {
    static T: OnceLock<Tables> = OnceLock::new();
    T.get_or_init(|| {
        let to_xyz = [rgb_to_xyz(XY_709), rgb_to_xyz(XY_2020)];
        let from_xyz = [invert(to_xyz[0]), invert(to_xyz[1])];
        let narrow = |m: Matrix64| m.map(|r| r.map(|v| v as f32));
        Tables { to_xyz, from_xyz, wide_to_709: narrow(mul(from_xyz[0], to_xyz[1])), wide_from_709: narrow(mul(from_xyz[1], to_xyz[0])) }
    })
}

#[inline]
fn apply(m: &Matrix3, [r, g, b]: [f32; 3]) -> [f32; 3] {
    [m[0][0] * r + m[0][1] * g + m[0][2] * b, m[1][0] * r + m[1][1] * g + m[1][2] * b, m[2][0] * r + m[2][1] * g + m[2][2] * b]
}

impl Space {
    pub const ALL: [Space; 2] = [Space::Rec709, Space::Rec2020];

    pub fn id(self) -> &'static str {
        match self {
            Space::Rec709 => "rec709",
            Space::Rec2020 => "rec2020",
        }
    }

    /// Anything unknown is Rec. 709: a graph from a build that knows a
    /// space this one does not still opens, in the space every older
    /// photograph is in.
    pub fn from_id(id: &str) -> Space {
        match id {
            "rec2020" => Space::Rec2020,
            _ => Space::Rec709,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Space::Rec709 => "Rec. 709",
            Space::Rec2020 => "Rec. 2020",
        }
    }

    /// The space a node is running in: what the executor handed it, or
    /// what a Source node itself says.
    pub fn of(node: &Node) -> Space {
        match node.params.get(WORKING_SPACE_PARAM) {
            Some(ParamValue::Text(id)) => Space::from_id(id),
            _ => Space::Rec709,
        }
    }

    /// The space a graph's photograph is in: its Source node's. Prefers
    /// enabled, connected source nodes (with outgoing wires) so stray or
    /// disabled sources cannot override the live chain, falling back to any
    /// source node when the graph has no wired sources (e.g. unit tests).
    pub fn of_graph(graph: &Graph) -> Space {
        let space_of = |n: &Node| match n.params.get(WORKING_SPACE_PARAM) {
            Some(ParamValue::Text(id)) => Some(Space::from_id(id)).filter(|s| *s != Space::Rec709),
            _ => None,
        };
        let has_outgoing = |id: &str| graph.connections().iter().any(|c| c.from.0 == id);
        let any_wired = graph.nodes().any(|n| n.node_type == SOURCE_TYPE && n.enabled && has_outgoing(&n.id));
        if any_wired {
            graph
                .nodes()
                .filter(|n| n.node_type == SOURCE_TYPE && n.enabled && has_outgoing(&n.id))
                .find_map(space_of)
                .unwrap_or_default()
        } else {
            graph
                .nodes()
                .filter(|n| n.node_type == SOURCE_TYPE)
                .find_map(space_of)
                .unwrap_or_default()
        }
    }

    /// A picture coming into the graph from outside it, as this space's
    /// numbers. Everything outside a graph is Rec. 709: a decoded
    /// photograph, a File or Catalog picture, a raster a model made
    /// from one. `display` is for a picture held display-encoded (a
    /// File placed as an art layer), which goes through scene light
    /// and back. Rec. 709 hands back the picture it was given, not a
    /// copy.
    pub fn entering(self, img: &std::sync::Arc<crate::ImageBuf>, display: bool) -> std::sync::Arc<crate::ImageBuf> {
        if self == Space::Rec709 {
            return img.clone();
        }
        let mut out = (**img).clone();
        self.enter(&mut out, display);
        std::sync::Arc::new(out)
    }

    /// `entering` in place, for rows a source made on demand.
    pub fn enter(self, img: &mut crate::ImageBuf, display: bool) {
        cross(Space::Rec709, self, img, display);
    }

    /// A picture going out of the graph, back as the Rec. 709 numbers
    /// everything outside one reads: the encoders, the scopes, the
    /// numbers under the pointer, a model fed a rendered frame. A color
    /// Rec. 709 cannot hold goes out as a sample below zero, which is
    /// how the output spaces are handed one. `display` as in
    /// `entering`. Rec. 709 hands back the picture it was given.
    pub fn leaving(self, img: &std::sync::Arc<crate::ImageBuf>, display: bool) -> std::sync::Arc<crate::ImageBuf> {
        if self == Space::Rec709 {
            return img.clone();
        }
        let mut out = (**img).clone();
        self.leave(&mut out, display);
        std::sync::Arc::new(out)
    }

    /// `leaving` in place, for a frame nothing else holds.
    pub fn leave(self, img: &mut crate::ImageBuf, display: bool) {
        cross(self, Space::Rec709, img, display);
    }

    /// A picture that left through `leave` as scene light, the way
    /// every render leaves, that was held display-encoded inside the
    /// graph (the Finish stack's layers): as it would have left through
    /// the display curve. Rec. 709 leaves it as it is.
    pub fn left_as_display(self, img: &mut crate::ImageBuf) {
        if self != Space::Rec709 {
            self.enter(img, false);
            self.leave(img, true);
        }
    }

    /// `leaving` for whatever a node answered: a mask has no color and
    /// goes out as it is.
    pub fn leaving_value(self, v: crate::Value, display: bool) -> crate::Value {
        match v {
            crate::Value::Image(i) if self != Space::Rec709 => crate::Value::Image(match std::sync::Arc::try_unwrap(i) {
                Ok(mut own) => {
                    self.leave(&mut own, display);
                    std::sync::Arc::new(own)
                }
                Err(shared) => self.leaving(&shared, display),
            }),
            v => v,
        }
    }

    /// `leaving_value` for what `node_id` answers in `graph`: a picture
    /// that holds something other than color goes out as it is, as a mask
    /// does, and one held display-encoded goes through the display curve.
    pub fn leaving_node(graph: &Graph, node_id: &str, v: crate::Value) -> crate::Value {
        if Space::holds_data(graph, node_id) {
            return v;
        }
        let display = Space::holds_display(graph, node_id);
        Space::of_graph(graph).leaving_value(v, display)
    }

    /// Whether what `node_id` answers is numbers rather than color: a
    /// normal map, whose red, green and blue are a direction, straight
    /// from its node or through nodes that only hand a picture on (Output,
    /// a crop, one switched off). Converted between color spaces, the
    /// directions read back from it were wrong. A node that works on the
    /// map as a picture makes a picture of it.
    pub fn holds_data(graph: &Graph, node_id: &str) -> bool {
        let mut id = node_id;
        // A graph has no loops; the count only bounds a broken one.
        for _ in 0..=graph.nodes().count() {
            let Some(n) = graph.node(id) else { return false };
            let hands_on = !n.enabled || matches!(n.node_type.as_str(), "heeler.output" | "heeler.crop_rotate" | "heeler.depth_map");
            if !hands_on {
                return n.node_type == "heeler.depth_normals";
            }
            let Some(feed) = graph.incoming(id, "in") else { return false };
            id = &feed.from.0;
        }
        false
    }

    /// Whether what `node_id` answers is a picture held display-encoded:
    /// one that To Display made, or that came in that way, and that no To
    /// Scene has taken back since. The nodes between work on a picture
    /// without changing how it is held, so the answer is their input's;
    /// so it is for a node switched off, which hands its input on
    /// (Executor::passthrough). A Fill, a Gradient or a Gradient Map at
    /// full strength keeps nothing of its input: its picture is swatches,
    /// which are display-encoded (`named_display`) wherever the node sits.
    pub fn holds_display(graph: &Graph, node_id: &str) -> bool {
        let mut id = node_id;
        // A graph has no loops; the count only bounds a broken one.
        for _ in 0..=graph.nodes().count() {
            let Some(n) = graph.node(id) else { return false };
            // A source has nothing to hand on: off, it is the same picture.
            if crate::executor::is_source(&n.node_type) {
                return Space::display_held(n);
            }
            if n.enabled {
                match n.node_type.as_str() {
                    "heeler.to_display" | "heeler.fill" | "heeler.gradient" => return true,
                    "heeler.gradient_map" if n.params.get("amount").and_then(|v| v.as_f64()).unwrap_or(100.0) >= 100.0 => return true,
                    "heeler.to_scene" => return false,
                    _ if Space::display_held(n) => return true,
                    _ => {}
                }
            }
            let feed = n.inputs.iter().filter(|p| p.kind == PortKind::Image).find_map(|p| graph.incoming(id, &p.name));
            let Some(feed) = feed else { return false };
            id = &feed.from.0;
        }
        false
    }

    /// Whether a node makes its picture display-encoded by its own
    /// settings: a File or Catalog picture placed as an art layer, or an
    /// inpaint fill that lives on one. What a node answers in a graph is
    /// `holds_display`'s.
    pub fn display_held(node: &Node) -> bool {
        matches!(node.params.get("space"), Some(ParamValue::Text(s)) if s == "display")
            || (node.node_type == "heeler.inpaint"
                && matches!(node.params.get("hole"), Some(ParamValue::Text(s)) if s == "layer"))
    }

    /// The node an operator is run with: itself in Rec. 709, and a copy
    /// carrying the space in any other.
    pub(crate) fn mark<'n>(self, node: &'n Node, copy: &'n mut Option<Node>) -> &'n Node {
        if self == Space::Rec709 || node.node_type == SOURCE_TYPE {
            return node;
        }
        let mut marked = node.clone();
        marked.params.insert(WORKING_SPACE_PARAM.to_string(), ParamValue::Text(self.id().to_string()));
        copy.insert(marked)
    }

    /// The weights of red, green and blue in luminance: the Y row of
    /// the space's way to XYZ, at the four places its standard gives.
    pub fn luma_weights(self) -> [f32; 3] {
        match self {
            Space::Rec709 => [0.2126, 0.7152, 0.0722],
            Space::Rec2020 => [0.2627, 0.6780, 0.0593],
        }
    }

    /// Luminance. In Rec. 709 this is `buffers::luma` to the bit.
    #[inline]
    pub fn luma(self, r: f32, g: f32, b: f32) -> f32 {
        match self {
            Space::Rec709 => crate::buffers::luma(r, g, b),
            Space::Rec2020 => 0.2627 * r + 0.6780 * g + 0.0593 * b,
        }
    }

    /// Linear RGB in this space to XYZ at D65, and back.
    pub fn to_xyz(self) -> [[f64; 3]; 3] {
        tables().to_xyz[self as usize]
    }
    pub fn from_xyz(self) -> [[f64; 3]; 3] {
        tables().from_xyz[self as usize]
    }

    /// This space's numbers as Rec. 709 numbers and back, unclamped: a
    /// color Rec. 709 cannot hold comes out with a channel below zero.
    #[inline]
    pub fn to_rec709(self, rgb: [f32; 3]) -> [f32; 3] {
        match self {
            Space::Rec709 => rgb,
            Space::Rec2020 => apply(&tables().wide_to_709, rgb),
        }
    }
    #[inline]
    pub fn from_rec709(self, rgb: [f32; 3]) -> [f32; 3] {
        match self {
            Space::Rec709 => rgb,
            Space::Rec2020 => apply(&tables().wide_from_709, rgb),
        }
    }

    /// The matrix to another space, None where the two are the same.
    pub fn matrix_to(self, other: Space) -> Option<Matrix3> {
        match (self, other) {
            (Space::Rec709, Space::Rec709) | (Space::Rec2020, Space::Rec2020) => None,
            (Space::Rec2020, Space::Rec709) => Some(tables().wide_to_709),
            (Space::Rec709, Space::Rec2020) => Some(tables().wide_from_709),
        }
    }

    /// A picture in this space as the same picture in another, alpha
    /// as it was.
    pub fn convert(self, img: &crate::ImageBuf, to: Space) -> crate::ImageBuf {
        let mut out = img.clone();
        if let Some(m) = self.matrix_to(to) {
            use rayon::prelude::*;
            out.data.par_chunks_mut(4).for_each(|px| {
                let c = apply(&m, [px[0], px[1], px[2]]);
                px[..3].copy_from_slice(&c);
            });
        }
        out
    }

    /// A color a control names, which is a Rec. 709 color whatever
    /// the photograph is in (a swatch, a hue on a wheel, a tint), as
    /// this space's numbers. Scene-linear in and out.
    #[inline]
    pub fn named(self, rgb: [f32; 3]) -> [f32; 3] {
        self.from_rec709(rgb)
    }

    /// `named` for a swatch held display-encoded, as the art stack
    /// holds its colors: through scene light and back. Rec. 709 hands
    /// the swatch back as it came.
    pub fn named_display(self, rgb: [f32; 3]) -> [f32; 3] {
        match self {
            Space::Rec709 => rgb,
            _ => self.from_rec709(rgb.map(crate::ops::to_scene)).map(|c| crate::ops::to_display(c.clamp(0.0, 1.0))),
        }
    }

    /// OkLab of a color in this space, and back. OkLab is defined from
    /// XYZ, so the same color has the same OkLab in either space; the
    /// published matrices are for Rec. 709 primaries, and a wider space
    /// goes through them.
    #[inline]
    pub fn to_oklab(self, r: f32, g: f32, b: f32) -> [f32; 3] {
        let [r, g, b] = self.to_rec709([r, g, b]);
        crate::color::linear_to_oklab(r, g, b)
    }
    #[inline]
    pub fn from_oklab(self, lab: [f32; 3]) -> [f32; 3] {
        self.from_rec709(crate::color::oklab_to_linear(lab))
    }
}

/// `img` from one space's numbers to another's, in place. A picture
/// held display-encoded goes through scene light and back.
fn cross(from: Space, to: Space, img: &mut crate::ImageBuf, display: bool) {
    let Some(m) = from.matrix_to(to) else { return };
    use rayon::prelude::*;
    img.data.par_chunks_mut(4).for_each(|px| {
        let rgb = [px[0], px[1], px[2]];
        let c = if display {
            // The display curve is defined from zero up; a sample
            // below it keeps its sign through the mirrored curve.
            let dec = |v: f32| crate::ops::to_scene(v.abs()).copysign(v);
            let enc = |v: f32| crate::ops::to_display(v.abs()).copysign(v);
            apply(&m, rgb.map(dec)).map(enc)
        } else {
            apply(&m, rgb)
        };
        px[..3].copy_from_slice(&c);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f32, b: f32, tol: f32) -> bool {
        (a - b).abs() <= tol
    }

    #[test]
    fn ids_round_trip_and_an_unknown_one_is_rec709() {
        for s in Space::ALL {
            assert_eq!(Space::from_id(s.id()), s);
        }
        assert_eq!(Space::from_id("prophoto"), Space::Rec709);
        assert_eq!(Space::from_id(""), Space::Rec709);
        assert_eq!(Space::default(), Space::Rec709);
    }

    #[test]
    fn rec709_luma_is_the_engines_luma_to_the_bit() {
        for rgb in [[0.18f32, 0.18, 0.18], [1.0, 0.0, 0.0], [-0.2, 3.5, 0.01], [0.3, 0.6, 0.9]] {
            assert_eq!(Space::Rec709.luma(rgb[0], rgb[1], rgb[2]).to_bits(), crate::buffers::luma(rgb[0], rgb[1], rgb[2]).to_bits());
        }
    }

    #[test]
    fn luma_weights_are_the_y_row_and_sum_to_one() {
        for s in Space::ALL {
            let w = s.luma_weights();
            assert!(close(w[0] + w[1] + w[2], 1.0, 1e-6), "{s:?}");
            let y = s.to_xyz()[1];
            for i in 0..3 {
                assert!((w[i] as f64 - y[i]).abs() < 1e-4, "{s:?} weight {i}: {} against {}", w[i], y[i]);
            }
        }
    }

    /// ITU-R BT.2087's matrix from Rec. 709 to Rec. 2020.
    #[test]
    fn the_matrix_between_the_two_is_the_published_one() {
        let want = [[0.6274f32, 0.3293, 0.0433], [0.0691, 0.9195, 0.0114], [0.0164, 0.0880, 0.8956]];
        let got = Space::Rec709.matrix_to(Space::Rec2020).unwrap();
        for r in 0..3 {
            for c in 0..3 {
                assert!(close(got[r][c], want[r][c], 1e-4), "[{r}][{c}] {} against {}", got[r][c], want[r][c]);
            }
        }
        assert!(Space::Rec709.matrix_to(Space::Rec709).is_none());
        assert!(Space::Rec2020.matrix_to(Space::Rec2020).is_none());
    }

    #[test]
    fn a_gray_is_the_same_numbers_in_both() {
        let g = Space::Rec2020.to_rec709([0.18, 0.18, 0.18]);
        assert!(g.iter().all(|&v| close(v, 0.18, 1e-6)), "{g:?}");
    }

    #[test]
    fn a_color_rec709_cannot_hold_goes_below_zero_and_comes_back() {
        let green = [0.0f32, 1.0, 0.0];
        let narrow = Space::Rec2020.to_rec709(green);
        assert!(narrow[0] < -0.1 && narrow[2] < 0.0, "{narrow:?}");
        let back = Space::Rec2020.from_rec709(narrow);
        for i in 0..3 {
            assert!(close(back[i], green[i], 1e-5), "{back:?}");
        }
        assert_eq!(Space::Rec709.to_rec709(green), green);
    }

    #[test]
    fn luminance_of_a_color_is_the_same_in_either_space() {
        let wide = [0.2f32, 0.7, 0.1];
        let narrow = Space::Rec2020.to_rec709(wide);
        let (a, b) = (Space::Rec2020.luma(wide[0], wide[1], wide[2]), Space::Rec709.luma(narrow[0], narrow[1], narrow[2]));
        assert!(close(a, b, 2e-4), "{a} against {b}");
    }

    #[test]
    fn oklab_of_a_color_is_the_same_in_either_space_and_round_trips() {
        let wide = [0.05f32, 0.6, 0.02];
        let narrow = Space::Rec2020.to_rec709(wide);
        let (a, b) = (Space::Rec2020.to_oklab(wide[0], wide[1], wide[2]), Space::Rec709.to_oklab(narrow[0], narrow[1], narrow[2]));
        assert_eq!(a, b);
        let back = Space::Rec2020.from_oklab(a);
        for i in 0..3 {
            assert!(close(back[i], wide[i], 2e-4), "{back:?}");
        }
        let lab = Space::Rec709.to_oklab(0.3, 0.4, 0.5);
        assert_eq!(lab, crate::color::linear_to_oklab(0.3, 0.4, 0.5));
    }

    #[test]
    fn a_display_picture_that_left_as_scene_light_leaves_again_as_display() {
        let held = crate::ImageBuf::filled(2, 2, [0.8, 0.3, 0.15, 0.5]);
        let mut want = held.clone();
        Space::Rec2020.leave(&mut want, true);
        let mut got = held.clone();
        Space::Rec2020.leave(&mut got, false);
        assert!((0..3).any(|c| (got.data[c] - want.data[c]).abs() > 1e-3), "the two ways out differ");
        Space::Rec2020.left_as_display(&mut got);
        for (a, b) in got.data.iter().zip(&want.data) {
            assert!(close(*a, *b, 1e-5), "{:?} against {:?}", got.data, want.data);
        }
        let mut narrow = held.clone();
        Space::Rec709.left_as_display(&mut narrow);
        assert_eq!(narrow.data, held.data);
    }
}
