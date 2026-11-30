# Vendored libraries

Served from this app so that no code that reads a CV is loaded from a third-party server.
Files are copied unchanged from the npm packages named below.

| Folder | Package | Version | Licence | Files |
|---|---|---|---|---|
| `pdfjs/` | pdfjs-dist | 3.11.174 | Apache-2.0 | `build/pdf.min.js`, `build/pdf.worker.min.js` |
| `mammoth/` | mammoth | 1.6.0 | BSD-2-Clause | `mammoth.browser.min.js` |
| `jspdf/` | jspdf | 2.5.2 | MIT | `dist/jspdf.umd.min.js` |

Each folder holds the package's own `LICENSE` file.
