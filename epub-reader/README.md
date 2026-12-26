# Alam Reader: ad-free EPUB and PDF reader

A small reader app that installs on your phone from the browser (it's a PWA). It has no ads, no account and no tracking. Your books are stored only on your phone and it works offline.

## Features
- Opens **EPUB** and **PDF** files.
- Library with covers, reading progress and a "Continue reading" card. You can search and sort it.
- Paginated reading: tap the left or right edge, or swipe, to turn pages. Tap the middle to show the menu.
- Day, Sepia, Night and pure-Black (AMOLED) themes. PDFs follow the theme too: Night and Black show the pages in dark colours.
- EPUB settings for text size, line spacing, margins and font (including a Nastaliq option for Urdu), plus justified text.
- PDF reading as one continuous scroll or page by page. Pinch or double-tap to zoom (up to 600%).
- Page or scroll layout. On foldables like the Galaxy Z Fold, it shows two pages side by side when the phone is unfolded (you can turn this off in settings).
- Table of contents, bookmarks and full-text search inside a book (for PDFs that contain text, not plain scans).
- Remembers your position in every book. Shows the % read and the page you are on.
- Optional "Keep screen on".
- Android: you can **Share** an `.epub` or `.pdf` from Files, Downloads or another app straight to Alam Reader.

## Install on your phone
1. Open the app's web address in **Chrome** (Android) or **Safari** (iPhone).
2. Android: open the ⋮ menu and choose **Install app** (or **Add to Home screen**).
   iPhone: tap Share, then **Add to Home Screen**.
3. Open it from the home-screen icon and tap **+** to add EPUB or PDF files.

## Notes
- Removing the app or clearing the browser's site data deletes the stored books. Keep your original files.
- DRM-protected books (for example Google Play Books purchases) can't be opened. DRM-free EPUB and PDF files work.
- A password-protected PDF asks for its password each time it is opened. The password is not stored.
- Only add books you have the right to read.
- [Privacy policy](privacy.html): the app collects no data.
- Built with [epub.js](https://github.com/futurepress/epub.js) (BSD-2), [JSZip](https://stuk.github.io/jszip/) (MIT) and [PDF.js](https://mozilla.github.io/pdf.js/) (Apache-2.0). All three are bundled in `lib/`.
