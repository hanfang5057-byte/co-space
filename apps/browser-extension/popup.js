// popup.ts
var state = document.querySelector("#connection");
if (!state) throw new Error("Missing connection status element");
void (async () => {
  try {
    const response = await chrome.runtime.sendMessage({
      type: "review-api",
      method: "getTreeSnapshot"
    });
    state.textContent = response?.ok ? "\u6D4F\u89C8\u5668\u4E2D\u7684\u5BA1\u9605\u6570\u636E\u5DF2\u5C31\u7EEA\u3002" : response?.error || "\u6D4F\u89C8\u5668\u5B58\u50A8\u4E0D\u53EF\u7528\u3002";
  } catch {
    state.textContent = "\u6269\u5C55\u540E\u53F0\u6682\u4E0D\u53EF\u7528\u3002";
  }
})();
var open = document.querySelector("#open");
if (!open) throw new Error("Missing open button");
open.addEventListener("click", async () => {
  await chrome.tabs.create({ url: chrome.runtime.getURL("review.html") });
});
