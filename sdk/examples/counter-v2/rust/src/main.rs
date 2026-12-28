fn main() {
    use std::io::{BufRead, Write};
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    for line in stdin.lock().lines() {
        let line = line.expect("stdin");
        if line.trim().is_empty() { continue; }
        writeln!(out, "{}", slop_counter::dispatch_json(&line)).expect("stdout");
        out.flush().expect("flush");
    }
}
