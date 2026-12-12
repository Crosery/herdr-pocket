import ExpoModulesCore
import WebKit

/// An in-memory document. Install the resource filter before the first load,
/// including when the props change while WebKit is compiling the rules.
final class PocketHtmlPreview: ExpoView, WKNavigationDelegate {
  let onPreviewError = EventDispatcher()
  private let browser: WKWebView
  private var pendingHTML: String?
  private var ready = false
  private var failed = false

  required init(appContext: AppContext? = nil) {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.defaultWebpagePreferences.allowsContentJavaScript = false
    config.preferences.javaScriptCanOpenWindowsAutomatically = false
    config.dataDetectorTypes = []
    browser = WKWebView(frame: .zero, configuration: config)
    super.init(appContext: appContext)
    clipsToBounds = true
    browser.navigationDelegate = self
    browser.allowsLinkPreview = false
    addSubview(browser)

    let rules = #"[{"trigger":{"url-filter":".*"},"action":{"type":"block"}},{"trigger":{"url-filter":"^data:"},"action":{"type":"ignore-previous-rules"}},{"trigger":{"url-filter":"^about:blank"},"action":{"type":"ignore-previous-rules"}}]"#
    WKContentRuleListStore.default().compileContentRuleList(
      forIdentifier: "PocketHtmlInlineOnly", encodedContentRuleList: rules
    ) { [weak self] list, _ in
      guard let self else { return }
      guard let list else {
        self.failed = true
        self.onPreviewError()
        return
      }
      self.browser.configuration.userContentController.add(list)
      self.ready = true
      if let html = self.pendingHTML { self.render(html) }
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    browser.frame = bounds
  }

  func render(_ html: String) {
    if failed { onPreviewError(); return }
    guard ready else { pendingHTML = html; return }
    pendingHTML = nil
    browser.loadHTMLString(html, baseURL: nil)
  }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
               decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    let document = action.targetFrame?.isMainFrame == true && action.navigationType == .other
      && action.request.url?.absoluteString == "about:blank"
    decisionHandler(document ? .allow : .cancel)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { onPreviewError() }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    if (error as NSError).code != NSURLErrorCancelled { onPreviewError() }
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    if (error as NSError).code != NSURLErrorCancelled { onPreviewError() }
  }
}
