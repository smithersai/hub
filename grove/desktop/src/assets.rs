//! Offline only. The asset resolver never consults the file system or network.
use gpui::{AssetSource, SharedString};
use std::borrow::Cow;

pub struct Artwork;

impl AssetSource for Artwork {
    fn list(&self, _: &str) -> gpui::Result<Vec<SharedString>> {
        Ok(vec![])
    }

    fn load(&self, path: &str) -> gpui::Result<Option<Cow<'static, [u8]>>> {
        let d = match path {
            "forest.webp" => {
                return Ok(Some(Cow::Borrowed(include_bytes!("../assets/forest.webp"))));
            }
            "sprout" => return Ok(Some(Cow::Borrowed(include_bytes!("../assets/sprout.svg")))),
            "code" => "M8 6L2 12L8 18M16 6L22 12L16 18M14 3L10 21",
            "issues" => {
                "M22 12A10 10 0 1 0 2 12A10 10 0 1 0 22 12M14 12A2 2 0 1 0 10 12A2 2 0 1 0 14 12"
            }
            "changes" => {
                "M5 8V16M8 5A3 3 0 1 0 2 5A3 3 0 1 0 8 5M8 19A3 3 0 1 0 2 19A3 3 0 1 0 8 19M22 19A3 3 0 1 0 16 19A3 3 0 1 0 22 19M19 16V9Q19 5 15 5H12M15 2L12 5L15 8"
            }
            "branch" => {
                "M6 3V15M9 18A3 3 0 1 0 3 18A3 3 0 1 0 9 18M21 6A3 3 0 1 0 15 6A3 3 0 1 0 21 6M18 9Q18 17 9 18"
            }
            "chat" => "M3 4H21V17H10L4 21V17H3ZM7 9H17M7 13H14",
            "runs" => "M22 12A10 10 0 1 0 2 12A10 10 0 1 0 22 12M10 8L16 12L10 16Z",
            "history" => "M3 10A9 9 0 1 1 5 18M3 4V10H9M12 7V12L16 14",
            "file" => "M5 2H14L19 7V22H5ZM13 2V8H19",
            "folder" => "M2 5Q2 4 3 4H9L12 7H21Q22 7 22 8V18Q22 20 20 20H4Q2 20 2 18Z",
            "book" => "M12 6Q8 3 2 5V19Q8 17 12 20Q16 17 22 19V5Q16 3 12 6V20",
            "search" => "M16 10A6.5 6.5 0 1 0 3 10A6.5 6.5 0 1 0 16 10M15 15L21 21",
            "copy" => "M9 9H21V21H9ZM15 6V3H3V15H6",
            "check" => "M4 12L10 18L20 6",
            "close" => "M6 6L18 18M18 6L6 18",
            "down" => "M5 9L12 16L19 9",
            "open" => "M21 10V7H12L9 4H2V20H20L23 10H6L2 20",
            "edit" => "M4 16L17 3L21 7L8 20L3 21ZM14 6L18 10",
            "agent" => "M12 3V7M4 7H20V20H4ZM9 12V14M15 12V14M2 12V16M22 12V16",
            "device" => "M4 4H20V16H4ZM2 20H22",
            "refresh" => "M4 10A8 8 0 0 1 18 6L20 9M20 4V9H15M20 14A8 8 0 0 1 6 18L4 15M4 20V15H9",
            "plus" => "M12 4V20M4 12H20",
            "back" => "M20 12H4M11 5L4 12L11 19",
            _ => return Ok(None),
        };
        let fill = if path == "folder" { "black" } else { "none" };
        Ok(Some(Cow::Owned(format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><path d="{d}" fill="{fill}" stroke="black" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>"#
        ).into_bytes())))
    }
}
