// The desktop package selects a single browser for capture, login,
// exploration and Playwright workers. Keep Playwright's web defaults.
export function browserOptions(headless) {
  const channel = process.env.AUTOSTAGE_BROWSER_CHANNEL;
  return channel ? { channel, headless } : { headless };
}
