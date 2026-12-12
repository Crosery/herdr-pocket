package dev.crosery.pocket

import android.content.Context
import android.os.Build
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.io.ByteArrayInputStream

/** A read-only document, with no JS interface, external navigation or device file access. */
class PocketHtmlPreview(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onPreviewError by EventDispatcher()
  private var browser: WebView? = null

  private fun createBrowser(): WebView = WebView(context).apply {
    layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
    settings.apply {
      javaScriptEnabled = false
      allowFileAccess = false
      allowContentAccess = false
      blockNetworkLoads = true
      domStorageEnabled = false
      cacheMode = WebSettings.LOAD_NO_CACHE
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      setGeolocationEnabled(false)
      builtInZoomControls = true
      displayZoomControls = false
      useWideViewPort = true
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      importantForAutofill = IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
    }
    setOnLongClickListener { true }
    webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

      // WebView does not invoke this hook for inline data: images. Block all other subresources.
      override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
        WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))

      override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
        if (request.isForMainFrame && view === browser) onPreviewError(emptyMap())
      }

      override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        if (view === browser) {
          dispose()
          onPreviewError(emptyMap())
        }
        return true
      }
    }
    this@PocketHtmlPreview.addView(this)
  }

  fun render(html: String) {
    try {
      val view = browser ?: createBrowser().also { browser = it }
      view.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null)
    } catch (_: RuntimeException) {
      // Some Android builds ship with their system WebView provider disabled.
      post { onPreviewError(emptyMap()) }
    }
  }

  fun dispose() {
    val view = browser ?: return
    browser = null
    removeView(view)
    view.destroy()
  }
}
