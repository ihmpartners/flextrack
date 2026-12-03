// Where the app finds its cloud API (accounts, subscriptions, sync).
// Empty means "the same site the app is served from", which is right when the
// Cloudflare Worker serves the app. The GitHub Pages workflow replaces this file
// with your Worker's address, taken from the FLEXLOG_API_URL repository variable.
window.FLEXLOG_API = "";
