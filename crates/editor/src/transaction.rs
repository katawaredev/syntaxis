//! Translate `CodeMirror` transactions against the original document, not earlier edits.

use std::{borrow::Cow, cell::LazyCell};

/// Apply `(start, end, insertion)` changes using `CodeMirror` UTF-16 coordinates.
/// Invalid or overlapping ranges leave the entire document unchanged.
pub fn apply_editor_transaction<'a>(
    value: &mut String,
    mut edits: impl Iterator<Item = (usize, usize, &'a str)>,
) -> bool {
    let Some(first) = edits.next() else {
        return true;
    };
    // Only inspect the line ending if an insertion actually contains a newline.
    let crlf = LazyCell::new(|| {
        value
            .split_once('\n')
            .is_some_and(|(line, _)| line.ends_with('\r'))
    });
    let insertion_text = |text: &'a str| {
        if text.contains('\n') && !text.contains('\r') && *crlf {
            Cow::Owned(text.replace('\n', "\r\n"))
        } else {
            Cow::Borrowed(text)
        }
    };
    let mut cursor = DocumentCursor::new(value);
    let Some(second) = edits.next() else {
        // Ordinary typing needs neither an edit vector nor a second document.
        let Some(start) = cursor.advance(first.0) else {
            return false;
        };
        let Some(end) = cursor.advance(first.1) else {
            return false;
        };
        let insertion = insertion_text(first.2);
        value.replace_range(start..end, &insertion);
        return true;
    };

    let mut batch = [first, second].into_iter().chain(edits).collect::<Vec<_>>();
    // Stable ordering preserves simultaneous insertions at the same position.
    batch.sort_by_key(|&(start, end, _)| (start, end));
    let mut output = String::with_capacity(value.len());
    let mut previous = 0;
    for (from, to, text) in batch {
        let Some(start) = cursor.advance(from) else {
            return false;
        };
        let Some(end) = cursor.advance(to) else {
            return false;
        };
        output.push_str(&value[previous..start]);
        output.push_str(&insertion_text(text));
        previous = end;
    }
    output.push_str(&value[previous..]);
    *value = output;
    true
}

struct DocumentCursor<'a> {
    chars: std::str::CharIndices<'a>,
    position: usize,
}

impl<'a> DocumentCursor<'a> {
    fn new(value: &'a str) -> Self {
        Self {
            chars: value.char_indices(),
            position: 0,
        }
    }

    fn advance(&mut self, target: usize) -> Option<usize> {
        while self.position < target {
            let (_, character) = self.chars.next()?;
            // CodeMirror counts a line break as one position even for CRLF files.
            if character == '\r' && self.chars.as_str().starts_with('\n') {
                self.chars.next()?;
            }
            self.position += character.len_utf16();
        }
        // A backwards move means overlap, a reversed range or a split surrogate.
        (self.position == target).then_some(self.chars.offset())
    }
}

#[cfg(test)]
mod tests {
    use super::apply_editor_transaction;

    #[test]
    fn mixed_width_edits_use_original_coordinates_in_any_order() {
        let mut value = String::from("a\r\n😀b\r\nc");
        let edits = [(6, 7, "d\ne"), (2, 4, "🙂"), (1, 2, "")];
        assert!(apply_editor_transaction(&mut value, edits.into_iter()));
        assert_eq!(value, "a🙂b\r\nd\r\ne");
    }

    #[test]
    fn single_edit_after_crlf_preserves_line_endings() {
        let mut value = String::from("a\r\nb");
        assert!(apply_editor_transaction(
            &mut value,
            [(2, 2, "x\n")].into_iter()
        ));
        assert_eq!(value, "a\r\nx\r\nb");
    }

    #[test]
    fn invalid_late_range_rolls_back_the_whole_transaction() {
        for invalid in [(1, 3, ""), (2, 3, ""), (4, 3, ""), (4, 5, "")] {
            let mut value = String::from("ab😀");
            assert!(!apply_editor_transaction(
                &mut value,
                [(0, 2, "x"), invalid].into_iter()
            ));
            assert_eq!(value, "ab😀");
        }
    }

    #[test]
    fn simultaneous_insertions_keep_input_order() {
        let mut value = String::from("ab");
        let edits = [(1, 1, "1"), (1, 1, "2"), (1, 2, "3")];
        assert!(apply_editor_transaction(&mut value, edits.into_iter()));
        assert_eq!(value, "a123");
    }
}
