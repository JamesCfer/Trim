package app.trim

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.view.View
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import java.io.File

/**
 * The app is a native shell around the Trim web app: all data and logic live on
 * the server. The shell adds the camera, notifications for the meal clock and
 * weekly weigh-in, pull to refresh and an offline screen.
 */
class MainActivity : ComponentActivity() {

    private lateinit var web: WebView
    private lateinit var swipe: SwipeRefreshLayout
    private lateinit var offline: View
    private lateinit var splash: View

    private val baseUri: Uri = Uri.parse(BuildConfig.BASE_URL)
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var cameraPhotoUri: Uri? = null
    private var loadFailed = false

    private val pickPhoto = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val callback = filePathCallback ?: return@registerForActivityResult
        filePathCallback = null
        if (result.resultCode != RESULT_OK) {
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }
        // Gallery picks come back as data; camera shots were written to cameraPhotoUri.
        val picked = result.data?.data
        val uri = picked ?: cameraPhotoUri
        callback.onReceiveValue(uri?.let { arrayOf(it) })
    }

    private val askNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        web = findViewById(R.id.web)
        swipe = findViewById(R.id.swipe)
        offline = findViewById(R.id.offline)
        splash = findViewById(R.id.splash)

        Reminders.createChannels(this)
        CookieManager.getInstance().setAcceptCookie(true)

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            mediaPlaybackRequiresUserGesture = true
        }
        web.addJavascriptInterface(WebBridge(this), "TrimAndroid")
        web.webViewClient = TrimWebViewClient()
        web.webChromeClient = TrimChromeClient()

        swipe.setColorSchemeResources(R.color.brand)
        swipe.setOnRefreshListener { web.reload() }
        // Only allow pull to refresh when the page is scrolled to the top.
        swipe.setOnChildScrollUpCallback { _, _ -> web.scrollY > 0 }

        findViewById<View>(R.id.retry).setOnClickListener {
            offline.visibility = View.GONE
            loadFailed = false
            web.reload()
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (web.canGoBack()) web.goBack() else finish()
            }
        })

        if (savedInstanceState != null) web.restoreState(savedInstanceState) else web.loadUrl(BuildConfig.BASE_URL)

        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        web.saveState(outState)
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
    }

    private fun isOwnSite(uri: Uri) = uri.scheme == baseUri.scheme && uri.host == baseUri.host

    private inner class TrimWebViewClient : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val uri = request.url
            if (isOwnSite(uri) && !uri.path.orEmpty().endsWith(".apk")) return false
            // Anything else (including the APK download) opens outside the app.
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
            return true
        }

        override fun onPageFinished(view: WebView, url: String) {
            swipe.isRefreshing = false
            splash.visibility = View.GONE
            if (!loadFailed) offline.visibility = View.GONE
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) {
                loadFailed = true
                offline.visibility = View.VISIBLE
                splash.visibility = View.GONE
                swipe.isRefreshing = false
            }
        }
    }

    private inner class TrimChromeClient : WebChromeClient() {
        override fun onShowFileChooser(
            webView: WebView,
            callback: ValueCallback<Array<Uri>>,
            params: FileChooserParams,
        ): Boolean {
            filePathCallback?.onReceiveValue(null)
            filePathCallback = callback

            val photoDir = File(cacheDir, "photos").apply { mkdirs() }
            photoDir.listFiles()?.forEach { it.delete() }
            val photoFile = File.createTempFile("meal_", ".jpg", photoDir)
            val photoUri = FileProvider.getUriForFile(this@MainActivity, "$packageName.files", photoFile)
            cameraPhotoUri = photoUri

            val camera = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, photoUri)
                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val gallery = Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "image/*"
            }
            // Camera first: a photo of the meal is the normal flow, the gallery is a fallback.
            val chooser = Intent.createChooser(camera, getString(R.string.choose_photo)).apply {
                putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(gallery))
            }
            return try {
                pickPhoto.launch(chooser)
                true
            } catch (e: Exception) {
                filePathCallback = null
                false
            }
        }
    }
}
