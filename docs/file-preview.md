# Chat file preview

Choose **View** beside a download or select a loaded image thumbnail. The file opens in a dialog
with its size, a download action and fullscreen controls. Press Escape to dismiss it.
HTML retains its separate **Open** action. External URLs do not get a preview.

## Formats and limits

| File | Preview | Limit |
| --- | --- | --- |
| PDF | Continuous canvas pages with zoom, fit, rotation and text search. Search requires a text layer. | 40 MiB, 300 pages |
| DOCX | Styled paragraphs, headings, lists, tables, PNG and JPEG images on scrollable pages | 24 MiB |
| PPTX | Slide layouts, text, shapes, tables, PNG and JPEG images. Use arrow keys, thumbnails or Present. | 32 MiB, 500 slides |
| XLSX, XLS | Sheet tabs, cell search, formatted values, supported fills and merges. Only saved formula results are shown. | 16 MiB XLSX, 12 MiB XLS |
| CSV, TSV | First row as headings, search and column sorting. CSV detects comma, semicolon, pipe and tab. | 12 MiB |
| Markdown | Read the styled document or switch to Raw. Complex documents fall back to Raw. | 512 KiB |
| Text and source | UTF-8, line numbers, wrap, copy, search and syntax highlighting for known languages. JSON can be reformatted. | 2 MiB, 100,000 lines, 400 per view |
| ZIP | Browse folders, search, download individual entries and view supported non-ZIP files. | 40 MiB |
| Images, audio and video | Browser decoding and playback controls | 24 MiB images, 128 MiB audio or video |

Tables use a worker and virtual rows and columns. Before loading cells, the worker scans XLSX
worksheet XML or XLS binary records. The limits of 64 sheets, 200,000 rows and 300,000 cells
include hidden sheets. Sparse ranges, hyperlink ranges, shared strings and unusual package layouts
can also prevent preview. The original file remains available for download.
Office rendering approximates the saved layout. Fonts, pagination, charts, advanced shapes,
animations, embedded objects and complex formatting can differ or be omitted. Scanned PDFs have no OCR.
Password-protected documents and encrypted archives require a separate reader.

## Privacy and operation

The browser retrieves files from the existing authenticated routes and loads viewer modules locally.
No document is sent to an online viewer or written to a new server folder. The preview waits for
the bounded download before parsing. Closing it cancels active downloads and releases viewer resources.
Markdown uses the panel renderer with links disabled. Quotes and list items that reach 4,096
characters after joining lines display as plain text inside their respective blocks.
Office readers select known elements and local
raster images. They do not load remote references, run scripts or macros, or calculate formulas.

The ZIP32 reader accepts stored and Deflate entries with UTF-8 names. It rejects unsafe paths,
overlapping entries and encrypted data. Archives, including Office packages, are limited to 1,500
entries, 20 path components, 24 MiB per entry and 64 MiB total expanded size. Entries over 256 KiB
must stay within a 200 to 1 expansion ratio. Extraction checks actual size and CRC in memory.
Nested ZIP files are download-only.

Restart the panel after adding static files and reload the browser. No runtime CDN or Office installation
is required. To regenerate the browser libraries run `npm ci --include=dev` and `npm run vendor`.
SheetJS is pinned to its official distribution tarball in the lockfile.

For the optional browser regression test use a Python environment with Playwright, Chromium,
Pillow, python-docx, python-pptx, openpyxl, xlwt and reportlab. From the repository root run
`python scripts/screenshots/check_preview.py`. Set `CHROMIUM` to use a local browser executable
and `PREVIEW_SHOTS` to save screenshots. The test uses synthetic files and intercepts downloads.
