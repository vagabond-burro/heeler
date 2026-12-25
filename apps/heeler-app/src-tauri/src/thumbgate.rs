//! Which thumbnail the catalog may keep. A thumbnail renders for as long
//! as its photograph's graph takes, so one asked for first can finish
//! last: the edited one of a photograph whose edits were undone meanwhile
//! was stored over the unedited one, or into the place a reset had just
//! cleared. Each request takes a ticket, and a ticket is good until a
//! newer request, or a clear, comes in for the same photograph.
use heeler_catalog::{Catalog, ThumbKind};
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};

/// One photograph's place in line: the clears of the whole cache so far,
/// and the requests and clears of its own.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Ticket(u64, u64);

#[derive(Default)]
struct Line {
    all: u64,
    one: HashMap<String, u64>,
}

fn line() -> MutexGuard<'static, Line> {
    static LINE: OnceLock<Mutex<Line>> = OnceLock::new();
    LINE.get_or_init(Default::default).lock().unwrap_or_else(PoisonError::into_inner)
}

/// The photograph's place now, for a thumbnail that is only wanted while
/// there is none (the file's own preview): it outdates no other.
pub fn seen(image_id: &str) -> Ticket {
    let l = line();
    Ticket(l.all, l.one.get(image_id).copied().unwrap_or(0))
}

/// A place after every other: for a render through the photograph's graph
/// as it is now, and, by itself, for a clear.
pub fn next(image_id: &str) -> Ticket {
    let mut l = line();
    let n = l.one.entry(image_id.to_string()).or_insert(0);
    *n += 1;
    let n = *n;
    Ticket(l.all, n)
}

/// Every thumbnail on its way is outdated: the cache was cleared.
pub fn clear_all() {
    line().all += 1;
}

/// Stores a finished thumbnail, unless its ticket is no longer good. Run
/// with the catalog held, as the clears are, so neither can come between
/// the check and the write. A stored render outdates a preview that was
/// asked for before it.
pub fn store(c: &Catalog, ticket: Ticket, image_id: &str, kind: ThumbKind, jpeg: &[u8]) -> bool {
    if seen(image_id) != ticket || c.store_thumbnail(image_id, kind, jpeg).is_err() {
        return false;
    }
    if kind == ThumbKind::Rendered {
        next(image_id);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn catalog(ids: &[&str]) -> (tempfile::TempDir, Catalog) {
        let d = tempfile::tempdir().unwrap();
        let c = Catalog::open(&d.path().join("catalog.sqlite")).unwrap();
        for id in ids {
            c.add_image(id, Path::new(&format!("/photos/{id}.cr2")), None).unwrap();
        }
        (d, c)
    }
    fn held(c: &Catalog, id: &str) -> Option<Vec<u8>> {
        c.thumbnail(id).unwrap().map(|(_, d)| d)
    }

    /// The edits are undone while the edited thumbnail still renders. It
    /// finishes last, and the unedited one stays.
    #[test]
    fn an_edited_thumbnail_that_finishes_last_does_not_replace_the_unedited_one() {
        let (_d, c) = catalog(&["gate_undo"]);
        let id = "gate_undo";
        let edited = next(id);
        // The unedited save clears, then its thumbnail is asked for.
        next(id);
        c.clear_thumbnail(id).unwrap();
        let unedited = next(id);
        assert!(store(&c, unedited, id, ThumbKind::Rendered, b"unedited"));
        assert!(!store(&c, edited, id, ThumbKind::Rendered, b"edited"));
        assert_eq!(held(&c, id).as_deref(), Some(&b"unedited"[..]));
    }

    #[test]
    fn a_thumbnail_asked_for_before_a_clear_is_not_stored_after_it() {
        let (_d, c) = catalog(&["gate_reset", "gate_other"]);
        let (late, other) = (next("gate_reset"), next("gate_other"));
        next("gate_reset");
        assert!(!store(&c, late, "gate_reset", ThumbKind::Rendered, b"edited"));
        assert_eq!(held(&c, "gate_reset"), None);
        // Another photograph's is its own business.
        assert!(store(&c, other, "gate_other", ThumbKind::Rendered, b"other"));
    }

    #[test]
    fn a_preview_never_replaces_a_render_that_was_stored_meanwhile() {
        let (_d, c) = catalog(&["gate_preview"]);
        let id = "gate_preview";
        let render = next(id);
        let preview = seen(id);
        assert!(store(&c, render, id, ThumbKind::Rendered, b"rendered"));
        assert!(!store(&c, preview, id, ThumbKind::Embedded, b"camera"));
        // Nor does asking for a preview hold up a render on its way.
        let render = next(id);
        let _ = seen(id);
        assert!(store(&c, render, id, ThumbKind::Rendered, b"newer"));
        assert_eq!(held(&c, id).as_deref(), Some(&b"newer"[..]));
    }

    /// The commands go through the gate: no thumbnail is written past it,
    /// and every clear moves the line on.
    #[test]
    fn every_thumbnail_write_and_clear_goes_through_the_gate() {
        let src = include_str!("lib.rs");
        let command = |name: &str| {
            let start = src.find(&format!("async fn {name}(")).unwrap_or_else(|| panic!("{name}"));
            &src[start..start + src[start..].find("\n}\n").unwrap()]
        };
        for name in ["render_thumbnail", "load_thumbnail"] {
            let body = command(name);
            assert!(body.contains("thumbgate::store(") && !body.contains(".store_thumbnail("), "{name}");
            assert!(body.contains("with_open_catalog_at("), "{name} must not write to a catalog opened since");
            assert!(body.find("thumbgate::").unwrap() < body.find("spawn_blocking").unwrap(), "{name} takes its ticket when it is asked");
        }
        for name in ["reset_image_edits", "clear_thumbnail", "save_ui_graph"] {
            assert!(command(name).contains("thumbgate::next("), "{name}");
        }
        assert!(command("clear_thumbnails").contains("thumbgate::clear_all("));
    }
}
