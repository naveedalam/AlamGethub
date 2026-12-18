# Alam Reader: ad-free EPUB reader

A small reader app that installs on your phone from the browser (it's a PWA). It has no ads, no account and no tracking. Your books are stored only on your phone and it works offline.

## Features
- Library with covers, reading progress and a "Continue reading" card. You can search and sort it.
- Paginated reading: tap the left or right edge, or swipe, to turn pages. Tap the middle to show the menu.
- Day, Sepia, Night and pure-Black (AMOLED) themes.
- Settings for text size, line spacing, margins and font (including a Nastaliq option for Urdu), plus justified text.
- Page or scroll layout. On foldables like the Galaxy Z Fold, it shows two pages side by side when the phone is unfolded (you can turn this off in settings).
- Table of contents, bookmarks and full-text search inside a book.
- Remembers your position in every book. Shows the % read and how many pages are left in the chapter.
- Optional "Keep screen on".
- Android: you can **Share** an `.epub` from Files, Downloads or Z-Library straight to Alam Reader.

## Install on your phone
1. Open the app's web address in **Chrome** (Android) or **Safari** (iPhone).
2. Android: open the ⋮ menu and choose **Install app** (or **Add to Home screen**).
   iPhone: tap Share, then **Add to Home Screen**.
3. Open it from the home-screen icon and tap **+** to add EPUB files.

## Notes
- Removing the app or clearing the browser's site data deletes the stored books. Keep your original EPUB files.
- DRM-protected EPUBs (for example from Google Play Books purchases) can't be opened. DRM-free EPUBs work, including Z-Library downloads.
- Built with [epub.js](https://github.com/futurepress/epub.js) (BSD-2) and [JSZip](https://stuk.github.io/jszip/) (MIT). Both are bundled in `lib/`.
