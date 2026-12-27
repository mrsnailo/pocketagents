package com.pocketagents.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.RemoteViews
import com.pocketagents.MainActivity
import com.pocketagents.R
import com.pocketagents.supervisor.DeepLinks

/**
 * Quick-task widget (R4): one tap opens a new chat with the agent the owner used last
 * (`pocketagents://task`). Static content, so it never updates on its own.
 */
class QuickTaskWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        val open = PendingIntent.getActivity(
            context,
            REQUEST_CODE,
            Intent(context, MainActivity::class.java)
                .setAction(Intent.ACTION_VIEW)
                .setData(Uri.parse(DeepLinks.newTask()))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val views = RemoteViews(context.packageName, R.layout.widget_quick_task).apply {
            setOnClickPendingIntent(R.id.quick_task_root, open)
        }
        for (id in ids) manager.updateAppWidget(id, views)
    }

    private companion object {
        const val REQUEST_CODE = 0x7A51
    }
}
