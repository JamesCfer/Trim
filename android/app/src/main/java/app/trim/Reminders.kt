package app.trim

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent

/** Schedules local notifications for the meal clock and the weekly weigh-in. */
object Reminders {
    const val KIND_MEAL = "meal"
    const val KIND_WEIGH = "weigh"
    const val CHANNEL_MEALS = "meals"
    const val CHANNEL_WEIGH = "weigh"
    private const val PREFS = "reminders"

    fun createChannels(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_MEALS, context.getString(R.string.channel_meals), NotificationManager.IMPORTANCE_DEFAULT),
        )
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_WEIGH, context.getString(R.string.channel_weigh), NotificationManager.IMPORTANCE_DEFAULT),
        )
    }

    fun save(context: Context, mealAt: Long, weighInAt: Long) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putLong(KIND_MEAL, mealAt)
            .putLong(KIND_WEIGH, weighInAt)
            .apply()
    }

    /** Re-arms both alarms from saved times; also used after a reboot. */
    fun scheduleAll(context: Context) {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        schedule(context, KIND_MEAL, prefs.getLong(KIND_MEAL, 0L))
        schedule(context, KIND_WEIGH, prefs.getLong(KIND_WEIGH, 0L))
    }

    fun cancelAll(context: Context) {
        val am = context.getSystemService(AlarmManager::class.java)
        am.cancel(pending(context, KIND_MEAL))
        am.cancel(pending(context, KIND_WEIGH))
    }

    private fun schedule(context: Context, kind: String, at: Long) {
        val am = context.getSystemService(AlarmManager::class.java)
        val pi = pending(context, kind)
        am.cancel(pi)
        // Skip anything in the past; the app itself shows overdue meals and weigh-ins.
        if (at <= System.currentTimeMillis()) return
        // Inexact alarms need no special permission and a few minutes' drift is fine here.
        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
    }

    private fun pending(context: Context, kind: String): PendingIntent {
        val intent = Intent(context, ReminderReceiver::class.java).putExtra("kind", kind)
        return PendingIntent.getBroadcast(
            context,
            kind.hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
}
