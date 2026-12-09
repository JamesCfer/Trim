package app.trim

import android.content.Context
import android.webkit.JavascriptInterface
import org.json.JSONObject

/** Methods the web app calls as window.TrimAndroid.*. */
class WebBridge(private val context: Context) {

    /** Called after each dashboard refresh with the next meal time and weigh-in due date (epoch ms). */
    @JavascriptInterface
    fun scheduleReminders(json: String) {
        val data = runCatching { JSONObject(json) }.getOrNull() ?: return
        val mealAt = data.optLong("mealAt", 0L)
        val weighInAt = data.optLong("weighInAt", 0L)
        Reminders.save(context, mealAt, weighInAt)
        Reminders.scheduleAll(context)
    }

    @JavascriptInterface
    fun clearReminders() {
        Reminders.save(context, 0L, 0L)
        Reminders.cancelAll(context)
    }
}
