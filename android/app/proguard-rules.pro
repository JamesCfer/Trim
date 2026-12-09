# Keep the methods the web page calls through the JavaScript bridge.
-keepclassmembers class app.trim.WebBridge {
    @android.webkit.JavascriptInterface <methods>;
}
