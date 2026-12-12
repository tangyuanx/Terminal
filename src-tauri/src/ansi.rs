use crate::model::{Rule, Scope};
use regex::{Regex, RegexBuilder};
use std::ops::Range;

pub const MAX_FRAME: usize = 16 * 1024;
const MAX_CONTROL: usize = 8192;
const MAX_SGR_HISTORY: usize = 1024;
const ESC: u8 = 0x1b;

#[derive(Clone)]
pub struct CompiledRule {
    regex: Regex,
    color: Vec<u8>,
    scope: Scope,
}

pub fn compile(rules: &[Rule]) -> Result<Vec<CompiledRule>, String> {
    if rules.len() > 64 {
        return Err("最多支持 64 条高亮规则".into());
    }
    let mut compiled = Vec::new();
    for (index, rule) in rules.iter().enumerate().filter(|(_, rule)| rule.enabled) {
        if rule.pattern.is_empty() || rule.pattern.len() > 1024 {
            return Err(format!("规则 {} 的表达式须为 1–1024 字节", index + 1));
        }
        let color = rule
            .color
            .strip_prefix('#')
            .filter(|hex| hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(|| format!("规则 {} 的颜色无效", index + 1))?;
        let rgb = u32::from_str_radix(color, 16).unwrap();
        let color =
            format!("\x1b[38;2;{};{};{}m", rgb >> 16, rgb >> 8 & 255, rgb & 255).into_bytes();
        let pattern = if rule.regex {
            rule.pattern.clone()
        } else {
            let alternatives = rule
                .pattern
                .split('|')
                .map(str::trim)
                .filter(|word| !word.is_empty())
                .map(|word| {
                    let left = word
                        .chars()
                        .next()
                        .is_some_and(word_char)
                        .then_some(r"\b")
                        .unwrap_or("");
                    let right = word
                        .chars()
                        .last()
                        .is_some_and(word_char)
                        .then_some(r"\b")
                        .unwrap_or("");
                    format!("{left}{}{right}", regex::escape(word))
                })
                .collect::<Vec<_>>();
            if alternatives.is_empty() {
                return Err(format!("规则 {} 缺少关键词", index + 1));
            }
            format!("(?:{})", alternatives.join("|"))
        };
        let regex = RegexBuilder::new(&pattern)
            .case_insensitive(!rule.case_sensitive)
            .size_limit(512 * 1024)
            .build()
            .map_err(|e| format!("规则 {} 的正则无效：{e}", index + 1))?;
        compiled.push(CompiledRule {
            regex,
            color,
            scope: rule.scope,
        });
    }
    Ok(compiled)
}

#[derive(serde::Serialize)]
pub struct PreviewSpan {
    text: String,
    color: Option<String>,
}

pub fn preview(
    rules: &[Rule],
    lines: &[String],
    enabled: bool,
) -> Result<Vec<Vec<PreviewSpan>>, String> {
    if lines.len() > 8 || lines.iter().any(|line| line.len() > 512) {
        return Err("高亮预览文本超过上限".into());
    }
    let compiled = compile(rules)?;
    let colors = rules
        .iter()
        .filter(|rule| rule.enabled)
        .map(|rule| &rule.color)
        .collect::<Vec<_>>();
    Ok(lines
        .iter()
        .map(|line| {
            let mut styles = vec![None; line.len()];
            if enabled {
                for (id, rule) in compiled.iter().enumerate() {
                    for found in rule.regex.find_iter(line) {
                        let (start, end) = if rule.scope == Scope::Line {
                            (0, line.len())
                        } else {
                            (found.start(), found.end())
                        };
                        for style in &mut styles[start..end] {
                            *style = style.or(Some(id));
                        }
                        if rule.scope == Scope::Line {
                            break;
                        }
                    }
                }
            }
            let mut spans = Vec::new();
            let mut start = 0;
            while start < styles.len() {
                let mut end = start + 1;
                while end < styles.len() && styles[end] == styles[start] {
                    end += 1;
                }
                let color = styles[start].map(|id| colors[id].to_owned());
                spans.push(PreviewSpan {
                    text: line[start..end].to_owned(),
                    color,
                });
                start = end;
            }
            spans
        })
        .collect())
}

fn word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Escape {
    Start,
    Intermediate,
    Csi,
    String { osc: bool, esc: bool },
}

enum Token<'a> {
    Text(&'a [u8]),
    Control(&'a [u8]),
}

#[derive(Default)]
struct Parser {
    control: Vec<u8>,
    state: Option<Escape>,
}

impl Parser {
    fn feed(&mut self, input: &[u8], mut emit: impl FnMut(Token<'_>)) {
        let mut position = 0;
        while position < input.len() {
            let byte = input[position];
            if let Some(state) = self.state {
                if self.control.len() == MAX_CONTROL {
                    emit(Token::Control(&self.control));
                    self.control.clear();
                }
                if byte == ESC && !matches!(state, Escape::String { .. }) {
                    emit(Token::Control(&self.control));
                    self.control.clear();
                    self.state = Some(Escape::Start);
                } else {
                    self.state = match state {
                        _ if matches!(byte, 0x18 | 0x1a) => None,
                        Escape::Start => match byte {
                            b'[' => Some(Escape::Csi),
                            b']' => Some(Escape::String {
                                osc: true,
                                esc: false,
                            }),
                            b'P' | b'X' | b'^' | b'_' => Some(Escape::String {
                                osc: false,
                                esc: false,
                            }),
                            0x20..=0x2f => Some(Escape::Intermediate),
                            _ => None,
                        },
                        Escape::Intermediate => (0x20..=0x2f).contains(&byte).then_some(state),
                        Escape::Csi => (!(0x40..=0x7e).contains(&byte)).then_some(state),
                        Escape::String { osc, esc } => {
                            if (osc && byte == 7) || (esc && byte == b'\\') {
                                None
                            } else {
                                Some(Escape::String {
                                    osc,
                                    esc: byte == ESC,
                                })
                            }
                        }
                    };
                }
                self.control.push(byte);
                position += 1;
                if self.state.is_none() {
                    // An overlong sequence still reaches the terminal, but is never interpreted here.
                    emit(Token::Control(&self.control));
                    self.control.clear();
                }
                continue;
            }
            match byte {
                ESC => {
                    self.control.push(byte);
                    self.state = Some(Escape::Start);
                    position += 1;
                }
                0..=31 | 127 => {
                    position += 1;
                    emit(Token::Control(&input[position - 1..position]));
                }
                _ => {
                    let start = position;
                    position += 1;
                    while position < input.len() && input[position] >= 32 && input[position] != 127
                    {
                        position += 1;
                    }
                    emit(Token::Text(&input[start..position]));
                }
            }
        }
    }

    fn finish(&mut self) -> Vec<u8> {
        self.state = None;
        std::mem::take(&mut self.control)
    }
}

#[derive(Default)]
pub struct Stripper(Parser);

impl Stripper {
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(bytes.len());
        self.0.feed(bytes, |token| match token {
            Token::Text(bytes) | Token::Control(bytes @ [b'\n' | b'\r' | b'\t']) => {
                out.extend_from_slice(bytes)
            }
            _ => (),
        });
        out
    }
}

#[derive(Default)]
struct Screen {
    alternate: bool,
    saved_sgr: Option<(Vec<u8>, bool)>,
    sgr: Vec<u8>,
    restore_safe: bool,
}

impl Screen {
    fn observe(&mut self, bytes: &[u8]) {
        if bytes == b"\x1bc" || bytes == b"\x1b[!p" {
            self.sgr.clear();
            self.restore_safe = true;
            if bytes == b"\x1bc" {
                self.alternate = false;
                self.saved_sgr = None;
            }
            return;
        }
        if let Some(params) = sgr_params(bytes) {
            // A full reset discards the history. Selective resets and extended colors
            // are replayed verbatim to preserve every supported SGR attribute.
            if params.is_empty() || params == b"0" {
                self.sgr.clear();
                self.restore_safe = true;
            } else if params.starts_with(b"0;") || params.starts_with(b";") {
                self.sgr.clear();
                self.restore_safe = true;
                self.sgr.extend_from_slice(bytes);
            } else if self.sgr.len() + bytes.len() <= MAX_SGR_HISTORY && self.restore_safe {
                self.sgr.extend_from_slice(bytes);
            } else {
                self.sgr.clear();
                self.restore_safe = false;
            }
            return;
        }
        if let Some(params) = bytes
            .strip_prefix(b"\x1b[?")
            .and_then(|b| b.strip_suffix(b"h").or_else(|| b.strip_suffix(b"l")))
            && params
                .split(|b| *b == b';')
                .any(|p| matches!(p, b"47" | b"1047" | b"1049"))
        {
            let entering = bytes.ends_with(b"h");
            if entering && !self.alternate && params.split(|b| *b == b';').any(|p| p == b"1049") {
                self.saved_sgr = Some((self.sgr.clone(), self.restore_safe));
            } else if !entering && let Some((sgr, safe)) = self.saved_sgr.take() {
                self.sgr = sgr;
                self.restore_safe = safe;
            }
            self.alternate = entering;
        }
    }
}

fn sgr_params(bytes: &[u8]) -> Option<&[u8]> {
    bytes
        .strip_prefix(b"\x1b[")
        .and_then(|b| b.strip_suffix(b"m"))
        .filter(|params| {
            params
                .iter()
                .all(|b| b.is_ascii_digit() || matches!(b, b';' | b':'))
        })
}

pub struct Highlighter {
    parser: Parser,
    screen: Screen,
    rules: Vec<CompiledRule>,
    frame: Vec<u8>,
    plain: Vec<u8>,
    pieces: Vec<Piece>,
}

struct Piece {
    raw: Range<usize>,
    plain: Option<Range<usize>>,
}

impl Highlighter {
    pub fn new(rules: Vec<CompiledRule>) -> Self {
        Self {
            parser: Parser::default(),
            screen: Screen {
                restore_safe: true,
                ..Screen::default()
            },
            rules,
            frame: Vec::new(),
            plain: Vec::new(),
            pieces: Vec::new(),
        }
    }

    pub fn set_rules(&mut self, rules: Vec<CompiledRule>) {
        self.rules = rules;
    }

    pub fn push(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        let Self {
            parser,
            screen,
            rules,
            frame,
            plain,
            pieces,
        } = self;
        parser.feed(bytes, |token| match token {
            Token::Text(bytes) | Token::Control(bytes @ [b'\t'])
                if !screen.alternate && !rules.is_empty() =>
            {
                let mut bytes = bytes;
                while !bytes.is_empty() {
                    let cut = utf8_cut(bytes, bytes.len().min(MAX_FRAME - frame.len()));
                    if cut == 0 {
                        render(frame, plain, pieces, screen, rules, &mut out);
                        continue;
                    }
                    let offset = plain.len();
                    plain.extend_from_slice(&bytes[..cut]);
                    add_piece(frame, pieces, &bytes[..cut], Some(offset..plain.len()));
                    bytes = &bytes[cut..];
                }
            }
            Token::Control(bytes)
                if sgr_params(bytes).is_some()
                    && !screen.alternate
                    && !rules.is_empty()
                    && !frame.is_empty() =>
            {
                if frame.len() + bytes.len() > MAX_FRAME {
                    render(frame, plain, pieces, screen, rules, &mut out);
                }
                add_piece(frame, pieces, bytes, None);
            }
            Token::Text(bytes) => out.extend_from_slice(bytes),
            Token::Control(bytes) => {
                render(frame, plain, pieces, screen, rules, &mut out);
                screen.observe(bytes);
                out.extend_from_slice(bytes);
            }
        });
        out
    }

    pub fn flush(&mut self) -> Vec<u8> {
        let mut out = Vec::new();
        render(
            &mut self.frame,
            &mut self.plain,
            &mut self.pieces,
            &mut self.screen,
            &self.rules,
            &mut out,
        );
        out
    }

    pub fn finish(&mut self) -> Vec<u8> {
        let mut out = self.flush();
        out.extend(self.parser.finish());
        out
    }
}

fn add_piece(
    frame: &mut Vec<u8>,
    pieces: &mut Vec<Piece>,
    bytes: &[u8],
    plain: Option<Range<usize>>,
) {
    let start = frame.len();
    frame.extend_from_slice(bytes);
    if let Some(last) = pieces.last_mut()
        && let (Some(previous), Some(current)) = (&mut last.plain, &plain)
        && previous.end == current.start
        && last.raw.end == start
    {
        previous.end = current.end;
        last.raw.end = frame.len();
    } else {
        pieces.push(Piece {
            raw: start..frame.len(),
            plain,
        });
    }
}

fn render(
    frame: &mut Vec<u8>,
    plain: &mut Vec<u8>,
    pieces: &mut Vec<Piece>,
    screen: &mut Screen,
    rules: &[CompiledRule],
    out: &mut Vec<u8>,
) {
    if frame.is_empty() {
        return;
    }
    let mut colors = vec![None; plain.len()];
    if let Ok(text) = std::str::from_utf8(plain) {
        for (index, rule) in rules.iter().enumerate() {
            if rule.scope == Scope::Line && rule.regex.is_match(text) {
                for color in &mut colors {
                    color.get_or_insert(index);
                }
            } else if rule.scope == Scope::Word {
                for hit in rule.regex.find_iter(text) {
                    for color in &mut colors[hit.range()] {
                        color.get_or_insert(index);
                    }
                }
            }
        }
    }
    for Piece { raw, plain } in pieces.drain(..) {
        let bytes = &frame[raw];
        if let Some(range) = plain.filter(|_| screen.restore_safe) {
            let mut offset = 0;
            for group in colors[range].chunk_by(|left, right| left == right) {
                if let Some(index) = group[0] {
                    out.extend_from_slice(&rules[index].color);
                }
                out.extend_from_slice(&bytes[offset..offset + group.len()]);
                if group[0].is_some() {
                    out.extend_from_slice(b"\x1b[0m");
                    out.extend_from_slice(&screen.sgr);
                }
                offset += group.len();
            }
        } else {
            screen.observe(bytes);
            out.extend_from_slice(bytes);
        }
    }
    frame.clear();
    plain.clear();
}

// Avoid cutting a valid code point. Invalid byte sequences remain transparent.
pub fn utf8_cut(bytes: &[u8], cut: usize) -> usize {
    if cut == 0 || cut >= bytes.len() || bytes[cut] & 0xc0 != 0x80 {
        return cut;
    }
    let mut start = cut;
    while start > 0 && cut - start < 3 && bytes[start] & 0xc0 == 0x80 {
        start -= 1;
    }
    let width = match bytes[start] {
        0xc2..=0xdf => 2,
        0xe0..=0xef => 3,
        0xf0..=0xf4 => 4,
        _ => return cut,
    };
    let end = start + width;
    if end > cut && end <= bytes.len() && std::str::from_utf8(&bytes[start..end]).is_ok() {
        start
    } else {
        cut
    }
}

#[derive(Default)]
pub struct Utf8Chunks(Vec<u8>);

impl Utf8Chunks {
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<u8> {
        self.0.extend_from_slice(bytes);
        let mut offset = 0;
        while let Err(error) = std::str::from_utf8(&self.0[offset..]) {
            offset += error.valid_up_to();
            match error.error_len() {
                Some(length) => offset += length,
                None => {
                    let tail = self.0.split_off(offset);
                    return std::mem::replace(&mut self.0, tail);
                }
            }
        }
        std::mem::take(&mut self.0)
    }

    pub fn finish(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Settings;

    fn process(hl: &mut Highlighter, blocks: &[&[u8]]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for block in blocks {
            bytes.extend(hl.push(block));
        }
        bytes.extend(hl.flush());
        bytes
    }

    fn preset() -> Highlighter {
        Highlighter::new(compile(&Settings::default().rules).unwrap())
    }

    #[test]
    fn csi_osc_tokens_keywords_and_original_sgr_across_chunks() {
        let mut hl = preset();
        let result = process(
            &mut hl,
            &[
                b"\x1b[1;34",
                b"m\x1b]0;ER",
                b"ROR in title\x1b",
                b"\\line ER",
                b"ROR and ERRORS\r\n",
            ],
        );
        assert_eq!(result, b"\x1b[1;34m\x1b]0;ERROR in title\x1b\\line \x1b[38;2;247;132;137mERROR\x1b[0m\x1b[1;34m and ERRORS\r\n");
        assert_eq!(process(&mut hl, &[b"ER\x1b[3mROR"]), b"\x1b[38;2;247;132;137mER\x1b[0m\x1b[1;34m\x1b[3m\x1b[38;2;247;132;137mROR\x1b[0m\x1b[1;34m\x1b[3m");
    }

    #[test]
    fn case_sensitive_matches_and_preview_preserve_unicode_boundaries() {
        let rules = vec![Rule {
            name: "大写".into(),
            enabled: true,
            pattern: "ERROR|中文".into(),
            regex: true,
            case_sensitive: true,
            color: "#e58a8a".into(),
            scope: Scope::Word,
        }];
        let line = "error ERROR 中文";
        let result = preview(&rules, &[line.into()], true).unwrap();
        let chunks = &result[0];
        assert_eq!(chunks[0].text, "error ");
        assert!(chunks[0].color.is_none());
        assert_eq!(chunks[1].text, "ERROR");
        assert_eq!(chunks[3].text, "中文");
        assert_eq!(chunks[3].color.as_deref(), Some("#e58a8a"));
        let mut highlighter = Highlighter::new(compile(&rules).unwrap());
        let output = process(&mut highlighter, &[b"error ERROR\n"]);
        assert!(
            String::from_utf8(output)
                .unwrap()
                .starts_with("error \x1b[38;2;229;138;138mERROR")
        );
    }

    #[test]
    fn alternate_screen_47_1047_and_1049_bypasses_until_exit() {
        for mode in ["47", "1047", "1049"] {
            let mut hl = preset();
            let left = format!("\x1b[34m\x1b[?{mode}");
            let right = format!("\x1b[?{mode}lERROR");
            let result = process(
                &mut hl,
                &[
                    left.as_bytes(),
                    b"h\x1b[32mERROR in alternate\r\n",
                    right.as_bytes(),
                ],
            );
            let expected_sgr = if mode == "1049" {
                "\x1b[34m"
            } else {
                "\x1b[34m\x1b[32m"
            };
            let expected = format!(
                "{left}h\x1b[32mERROR in alternate\r\n\x1b[?{mode}l\x1b[38;2;247;132;137mERROR\x1b[0m{expected_sgr}"
            );
            assert_eq!(result, expected.as_bytes());
        }
    }

    #[test]
    fn regex_line_priority_prompt_flush_unicode_and_bounded_buffers() {
        let rules = [
            Rule {
                name: String::new(),
                enabled: true,
                pattern: "severity=[45][0-9]{2}".into(),
                color: "#01aABE".into(),
                regex: true,
                case_sensitive: false,
                scope: Scope::Line,
            },
            Rule {
                name: String::new(),
                enabled: true,
                pattern: "错误|ERROR".into(),
                color: "#ff0000".into(),
                regex: false,
                case_sensitive: false,
                scope: Scope::Word,
            },
        ];
        let mut hl = Highlighter::new(compile(&rules).unwrap());
        assert_eq!(
            process(&mut hl, &[b"service\tseverity=5", b"03 ERROR"]),
            b"\x1b[38;2;1;170;190mservice\tseverity=503 ERROR\x1b[0m"
        );
        assert_eq!(
            process(&mut hl, &["错误".as_bytes(), b" > "]),
            "\x1b[38;2;255;0;0m错误\x1b[0m > ".as_bytes()
        );
        assert!(hl.push(b"device$ ").is_empty());
        assert_eq!(hl.flush(), b"device$ ");
        let large = vec![b'x'; MAX_FRAME * 3];
        assert_eq!(process(&mut hl, &[&large]), large);
        let oversized = [b"\x1b]".as_slice(), &vec![b'x'; MAX_CONTROL * 3], b"\x1b\\"].concat();
        assert_eq!(process(&mut hl, &[&oversized]), oversized);
        let mut chunks = Utf8Chunks::default();
        let chinese = "中".as_bytes();
        assert!(chunks.feed(&chinese[..1]).is_empty());
        assert_eq!(chunks.feed(&chinese[1..]), chinese);
        assert_eq!(chunks.feed(b"\xffz"), b"\xffz");
        assert_eq!(utf8_cut("🙂x".as_bytes(), 3), 0);
        assert_eq!(utf8_cut(b"\x80\x80\x80", 2), 2);
    }
}
