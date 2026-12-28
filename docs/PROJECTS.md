# Projects: folders, zip files, public GitHub repos

`translate` accepts a whole project, not just one file. Every file is
translated per-file through the IR (source language detected by extension),
renamed to the target extension, directory structure preserved.
Untranslated files (docs, data, binary, unknown extensions) are copied
unchanged unless `--no-copy`. A file that refuses (T2) never aborts the
tree: the original is copied, the refusal is in the report, exit code 2.

```sh
# folder -> folder (default out: <name>-<to>)
bun src/cli.ts translate --to rust ./myproject --out ./myproject-rs
# folder -> zip, zip -> folder, zip -> zip
bun src/cli.ts translate --to go ./myproject --out app-go.zip
bun src/cli.ts translate --to python app.zip --out ./app-py
# public GitHub repo (shorthand, URL, /tree/<ref>/<subdir>, git@…)
bun src/cli.ts translate --to typescript owner/repo --out ./repo-ts
bun src/cli.ts translate --to go https://github.com/owner/repo/tree/main/src --out ./out
bun src/cli.ts translate --to python owner/repo --ref v1.2.0 --out out.zip
```

Options: `--from <lang>` restrict to one source language ·
`--include/--exclude <glob>` repeatable · `--allow-lossy` emit T2 anyway ·
`--report` full JSON report (`slop.project/1`: per-file status, tier,
losses, ignored list) on stderr. Summary line always on stderr.

Ignore rules: `.git`, `node_modules`, `dist`, `build`, `target`, `.next`,
`vendor`, `__pycache__`, `.venv` always ignored; root `.gitignore` and
`.slopignore` honored (globs, `dir/`, `!` negation on folder walks);
symlinks never followed; files over 1 MiB skipped with reason.

Safety: zip reading rejects path traversal, symlinks, duplicates,
encrypted/ZIP64/unsupported entries and zip bombs (200 MiB uncompressed
cap, ratio cap). GitHub fetch is public-only, no credentials ever sent,
100 MiB cap, 404 = not found or private. Output writing refuses
traversal and symlink escapes.

API: `walkDirectory`, `translateTree`, `writeTree` (`src/project.ts`),
`readZip`/`writeZip` (`src/zip.ts`, dependency-free),
`parseGitHubRepo`/`fetchGitHubRepo`/`stripRepoRoot` (`src/github.ts`).
