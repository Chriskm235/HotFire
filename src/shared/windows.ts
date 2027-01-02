/**
 * The names of the browser windows HotFire and the Game Master open for each other, so a second click
 * finds the window already open instead of opening another.
 *
 * The compact operator console is a small popup. Its "Game Master ↗" expands it into the full Game
 * Master in an ordinary tab, which shares the popup's simulation (a SharedWorker) and so takes over
 * the test in progress; then the popup closes.
 */
/** HotFire's tab. */
export const VIEWER_WINDOW = 'hotfire-viewer';
/** The full Game Master's tab. */
export const GM_WINDOW = 'hotfire-gm';
/** The compact operator console's popup. */
export const CONSOLE_WINDOW = 'hotfire-gm-console';
/** The popup's size: a narrow window the size of the console. */
export const CONSOLE_FEATURES = 'popup,width=380,height=600';
