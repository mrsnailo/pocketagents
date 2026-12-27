package com.pocketagents.browser

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.net.Uri
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.pocketagents.R
import java.net.URLEncoder

/**
 * The owner's own browser (Settings › Browser › Open browser): no agent, no task, full control.
 * It uses the `owner` Space, the same profile agents browse in by default, so a site the owner
 * signs in to here stays signed in for agents. HTTPS only; other schemes are blocked.
 */
object OwnerBrowser {
    const val START_URL = "https://www.google.com/"

    /** Address-bar text to a URL: keeps https, adds it to bare hosts, searches everything else. */
    fun resolve(input: String): String? {
        val text = input.trim()
        if (text.isEmpty()) return null
        val uri = Uri.parse(text)
        return when {
            uri.scheme.equals("https", ignoreCase = true) -> text
            uri.scheme != null && text.contains("://") -> null // http, file, intent, …: not here
            !text.contains(' ') && text.contains('.') -> "https://$text"
            else -> "https://www.google.com/search?q=" + URLEncoder.encode(text, "UTF-8")
        }
    }

    fun allowed(url: String?): Boolean = url != null && Uri.parse(url).scheme.equals("https", ignoreCase = true)
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun OwnerBrowserScreen(webView: WebView, onClose: () -> Unit) {
    var address by remember { mutableStateOf(webView.url ?: OwnerBrowser.START_URL) }
    var progress by remember { mutableIntStateOf(0) }
    var canBack by remember { mutableStateOf(false) }
    var canForward by remember { mutableStateOf(false) }
    var blocked by remember { mutableStateOf<String?>(null) }
    val focus = LocalFocusManager.current

    remember(webView) {
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val ok = OwnerBrowser.allowed(request.url.toString())
                if (!ok) blocked = "Only secure (https) pages open here."
                return !ok
            }
            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                blocked = null
                url?.let { address = it }
            }
            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                url?.let { address = it }
                canBack = view.canGoBack()
                canForward = view.canGoForward()
            }
            override fun onPageFinished(view: WebView, url: String?) {
                CookieManager.getInstance().flush() // keep sign-ins even if the process dies
            }
        }
        webView.webChromeClient = object : android.webkit.WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) { progress = newProgress }
        }
        true
    }

    Column(Modifier.fillMaxSize()) {
        Surface(color = MaterialTheme.colorScheme.surfaceContainer) {
            Column(Modifier.fillMaxWidth().statusBarsPadding()) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    IconButton(onClick = onClose) { Icon(painterResource(R.drawable.ms_close), contentDescription = "Close browser") }
                    OutlinedTextField(
                        value = address,
                        onValueChange = { address = it },
                        singleLine = true,
                        shape = RoundedCornerShape(24.dp),
                        placeholder = { Text("Search or type a web address") },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go, autoCorrectEnabled = false),
                        keyboardActions = KeyboardActions(onGo = {
                            val url = OwnerBrowser.resolve(address)
                            if (url == null) blocked = "Only secure (https) pages open here." else { webView.loadUrl(url); focus.clearFocus() }
                        }),
                        textStyle = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.weight(1f),
                    )
                    IconButton(onClick = { webView.reload() }) { Icon(painterResource(R.drawable.ms_refresh), contentDescription = "Reload") }
                }
                if (progress in 1..99) LinearProgressIndicator(progress = { progress / 100f }, modifier = Modifier.fillMaxWidth())
                blocked?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
                }
            }
        }
        AndroidView(factory = { webView }, modifier = Modifier.weight(1f).fillMaxWidth())
        Surface(color = MaterialTheme.colorScheme.surfaceContainer) {
            Row(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { webView.goBack() }, enabled = canBack) { Icon(painterResource(R.drawable.ms_arrow_back), contentDescription = "Back") }
                IconButton(onClick = { webView.goForward() }, enabled = canForward) { Icon(painterResource(R.drawable.ms_arrow_forward), contentDescription = "Forward") }
                Text(
                    "Signed-in sites here are shared with agents that browse",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.weight(1f).padding(start = 8.dp),
                    maxLines = 2,
                )
            }
        }
    }
}

/** A plain WebView for the owner: JS and DOM storage on, no file/content access, no popups. */
@SuppressLint("SetJavaScriptEnabled")
internal fun newOwnerWebView(context: android.content.Context): WebView = WebView(context).apply {
    settings.javaScriptEnabled = true
    settings.domStorageEnabled = true
    settings.allowFileAccess = false
    settings.allowContentAccess = false
    settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
    settings.setSupportMultipleWindows(false)
    CookieManager.getInstance().setAcceptCookie(true)
    CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
}
