# No Scroll for Shorts

A small Chrome extension that keeps YouTube Shorts on **one Short at a time**, on
both the desktop and mobile web versions of YouTube.

While it is on, the Shorts feed does not scroll. You can watch, listen, pause,
seek, open comments, change the volume, and go fullscreen — but the wheel,
trackpad, one- and two-finger touch swipes, scrollbar, keyboard scroll keys, and
YouTube's up/down arrows cannot move you to another Short. The Space key toggles
play/pause while the lock is on.

It also removes the Shorts entry from YouTube's navigation menus: the left guide
and the collapsed mini guide on desktop, and the bottom navigation bar on mobile
web.

The one exception is deliberate navigation: opening a link to another Short, using
the address bar, or going back/forward is allowed. The extension locks onto the new
Short once it loads. You can also toggle the extension off at any time.

## Install (load unpacked)

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select the project folder (the one that contains
   `manifest.json`).
4. Pin **No Scroll for Shorts** from the puzzle-piece menu.
5. Open a Short at `youtube.com/shorts/...` and refresh the tab once. (Tabs that
   were already open before installing do not have the content script yet.)

After that, the extension works on every Shorts page you visit. Click the toolbar
icon to turn the lock on or off.

On a phone, use a Chromium-based browser that supports extensions (for example
Kiwi Browser or Edge Canary). Chrome for Android itself does not allow extensions.
The mobile web layout at `m.youtube.com` is supported.

Loading the extension folder is enough for personal use. Publishing to the Chrome
Web Store is optional.

## Use

- The popup has one switch: **Lock Shorts scrolling**.
- The setting is stored with Chrome sync and applies to every open YouTube tab
  immediately. No page refresh is needed.
- Enabled by default.
- While the switch is on, the Shorts entry is hidden from each navigation menu
  on every YouTube page. Turn the switch off to bring it back.
- To leave the Short you are on, turn the switch off and scroll, or open a
  different Short from a link or the address bar.

## What stays usable

- Play/pause, mute, volume, captions and fullscreen.
- Both the desktop Shorts layout and the mobile web layout (`m.youtube.com`).
- Space toggles play/pause, even though the Shorts player often ignores Space
  itself.
- The seek bar, including touch dragging.
- If the native progress bar is clipped below the screen (short browser window or
  high page zoom), a slim fallback progress bar appears at the bottom of the
  screen. It tracks the active Short and can be clicked or dragged to seek.
- Comments and the description panel; they have their own scroll areas.
- The YouTube search box and the rest of the left guide.
- `Ctrl`+mouse-wheel browser zoom.
- Pinch-zoom on touch screens (one- and two-finger swipes over the feed are
  still blocked).

## What is blocked or hidden

- Mouse-wheel and trackpad scrolling over the feed.
- One-finger touch swipes over the feed.
- Two-finger (and other multi-finger) touch swipes over the feed, including
  diagonal ones.
- `↑`, `↓`, `PageUp`, `PageDown`, `Home`, `End` when focus is on the page or player.
- Dragging a scrollbar (the feed scrollbar is hidden).
- Middle-click autoscroll.
- YouTube's on-screen up/down navigation arrows (hidden while the lock is on).
- The Shorts entry in the desktop guide, the collapsed mini guide and the mobile
  bottom navigation bar (hidden while the extension is on).

## How it works

The feed is frozen in three layers:

1. **CSS** — a scoped class sets the Shorts scroll container to
   `overflow: hidden`, hides its scrollbar, and disables overscroll. All rules are
   scoped to `html.nss-active`, so the rest of YouTube is untouched.
2. **Input guards** — capture-phase listeners cancel wheel, touch (tracking
   every finger in the gesture), vertical navigation keys, and middle-click.
   Pinch-zoom is detected from the fingers moving apart or together and is left
   alone. The guards skip editable fields, inner scroll areas such as the
   comments panel, and the player controls.
3. **Scroll guard** — if anything still moves the feed, the scroll position is
   restored to the Short that was locked. A short "settle" window pauses this
   guard after an intentional navigation (URL change or a link click) so YouTube
   can move its player, then the lock re-engages.

Hiding the Shorts menu entry is separate from the lock and is pure CSS. While the
switch is on, `content.js` adds `html.nss-no-shorts-nav` on every YouTube page;
`shorts.css` then hides the Shorts entries in the guide, mini guide and mobile
bottom bar. `display: none` lets the remaining entries close up, and no nodes are
removed, so turning the extension off restores YouTube immediately.

Two player fixes are included:

- The Shorts player often ignores Space. While the lock is on, a Space press on
  the page or player explicitly calls the player's play/pause API. Space on a
  focused button, link or input is left alone.
- If the native progress bar ends up below the visible area (short window or high
  page zoom), a slim seekable fallback bar is placed at the bottom of the screen.
  It appears only when needed and is removed when the native bar is visible again.

YouTube's current Shorts UI uses a single `#shorts-player` that is moved between
`.reel-video-in-sequence-new` slots. The extension locks the slot that contains
the player. Older `ytd-reel-video-renderer[is-active]` pages are supported as a
fallback, and the scroll container is also discovered dynamically if YouTube
renames it.

On mobile web, YouTube renders a transform-driven carousel (`shorts-carousel`)
with a touch gesture overlay instead of a native scrolling feed. The extension
locks `#carousel-scrollable-wrapper` and tracks every finger and pointer in a
gesture. A coordinated drag moves the midpoint of the fingers and is cancelled;
a pinch moves them apart or together and is allowed, so pinch-zoom still works.
Horizontal seek gestures, player controls, and the comments/description bottom
sheet are left alone.

Current selectors (December 2026):

| Part | Selector |
| --- | --- |
| Shorts root | `ytd-shorts` |
| Feed scroller | `#shorts-container` |
| Active slot | `.reel-video-in-sequence-new` containing `#shorts-player` |
| Older active slot | `ytd-reel-video-renderer[is-active]` |
| Navigation arrows | `#navigation-button-up`, `#navigation-button-down`, `.navigation-container` |
| Comments / description panel | `#shorts-panel-container`, `#anchored-panel` |
| Mobile Shorts root | `shorts-carousel` (inside `ytm-app`) |
| Mobile feed | `#carousel-scrollable-wrapper` |
| Mobile active slot | `#carousel-player-slot` |
| Mobile player | `#movie_player` |
| Mobile comments / description | `ytm-engagement-panel`, `bottom-sheet-container` |
| Desktop Shorts nav entry | `ytd-guide-entry-renderer:has(a[title="Shorts"])` |
| Collapsed desktop Shorts nav entry | `ytd-mini-guide-entry-renderer:has(a[href="/shorts/"])` |
| Mobile Shorts nav entry | `ytm-pivot-bar-item-renderer:has(.pivot-shorts)` |

These are YouTube internals and can change at any time; the code keeps fallbacks
for each one.

## Project layout

```
manifest.json          Manifest V3, storage permission, content script
src/content.js         lock engine, input guards, SPA lifecycle
src/shorts.css         scoped freeze/hide rules
src/popup.html         toolbar popup
src/popup.css          popup styling (light/dark)
src/popup.js           setting read/write
icons/                 16/32/48/128 px PNG icons
```

No build step, no dependencies, no background worker, no external requests.

## Troubleshooting

- **Nothing happens on a Shorts tab:** refresh the tab after installing or
  reloading the extension. Also check that the popup switch is on.
- **On a phone:** Chrome for Android does not support extensions. Use a
  Chromium-based browser that does (for example Kiwi Browser or Edge Canary), or
  use desktop Chrome's device toolbar. The lock works on `m.youtube.com` and on
  YouTube's mobile layout.
- **YouTube changed its layout:** the selector logic lives in `src/content.js` and
  includes fallbacks. Update it and reload the extension at `chrome://extensions`.
- **It interferes with something:** click the toolbar icon and switch it off. The
  page returns to normal immediately.
- **The progress bar is missing:** in a short browser window or at high zoom, the
  native bar sits below the visible screen. The extension then shows a slim
  fallback bar at the bottom of the page; click or drag it to seek. If neither the
  native nor the fallback bar is visible, reload the extension and refresh the tab.
- **After editing the code:** click the reload icon on the extension card at
  `chrome://extensions`, then refresh the YouTube tab.

## Limitations

- Chromium-based browsers that support extensions: desktop Chrome, Edge, Brave,
  Opera and Vivaldi, and mobile browsers such as Kiwi Browser or Edge Canary.
  Chrome for Android itself does not allow extensions.
- It locks the full Shorts player. It does not hide Shorts shelves on the home
  page or search results.
- It is a self-control tool, not a security boundary. The toggle and DevTools are
  always available.
- YouTube's DOM is not a public API; future redesigns may require a selector
  update.

## Privacy

The extension asks only for the `storage` permission. It does not read, collect,
or transmit browsing data, and it makes no network requests. It runs a content
script only on `youtube.com` pages; the scroll lock activates only on `/shorts`,
and the enabled switch also applies the CSS class that hides the Shorts menu
entry.
