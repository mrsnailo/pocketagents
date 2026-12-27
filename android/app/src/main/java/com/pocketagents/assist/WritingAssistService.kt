package com.pocketagents.assist

import android.accessibilityservice.AccessibilityService
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Intent
import android.content.res.Configuration
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import com.pocketagents.R

/**
 * Writing assist floating button (Settings › Writing assist › Floating button).
 *
 * Watches only focus and window changes (never keystrokes), finds the focused editable field,
 * and shows a small button above it, kept clear of the keyboard and of the field's Send-side
 * corner. It never shows on password, PIN, number, phone or sensitive fields, or in hidden apps.
 * Field text is read only when the owner taps the button, handed to
 * [AssistActivity] in memory, and written back with ACTION_SET_TEXT (paste fallback).
 * Nothing is logged.
 */
class WritingAssistService : AccessibilityService() {
    private val main = Handler(Looper.getMainLooper())
    private lateinit var prefs: WritingAssistPrefs
    private lateinit var wm: WindowManager
    private var button: View? = null
    private var buttonParams: WindowManager.LayoutParams? = null
    private var pill: View? = null
    private var target: AccessibilityNodeInfo? = null
    private var targetPackage: String = ""
    private val evaluate = Runnable { evaluateFocus() }

    override fun onServiceConnected() {
        prefs = WritingAssistPrefs(this)
        wm = getSystemService(WindowManager::class.java)
        instance = this
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent) {
        if (!prefs.enabled || !prefs.bubble) { hideButton(); return }
        main.removeCallbacks(evaluate)
        main.postDelayed(evaluate, DEBOUNCE_MS)
    }

    override fun onInterrupt() = hideButton()

    override fun onDestroy() {
        hideButton()
        hidePill()
        if (instance === this) instance = null
        super.onDestroy()
    }

    // ---------------------------------------------------------------- focus

    private fun evaluateFocus() {
        val root = rootInActiveWindow ?: return hideButton()
        val pkg = root.packageName?.toString().orEmpty()
        if (!prefs.buttonAllowedIn(pkg)) return hideButton()
        val node = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        // Only once there is something to improve (selection changes fire as the owner types).
        if (node == null || !eligible(node) || fieldText(node).isBlank()) return hideButton()
        val bounds = Rect().also { node.getBoundsInScreen(it) }
        if (bounds.isEmpty) return hideButton()
        target = node
        targetPackage = pkg
        prefs.noteSeen(pkg)
        showButton(bounds, keyboardRect())
    }

    private fun eligible(node: AccessibilityNodeInfo): Boolean {
        if (!node.isEditable || node.isPassword || !node.isVisibleToUser) return false
        if (Build.VERSION.SDK_INT >= 34 && node.isAccessibilityDataSensitive) return false
        val cls = node.inputType and InputType.TYPE_MASK_CLASS
        if (cls == InputType.TYPE_CLASS_NUMBER || cls == InputType.TYPE_CLASS_PHONE || cls == InputType.TYPE_CLASS_DATETIME) return false
        val variation = node.inputType and InputType.TYPE_MASK_VARIATION
        if (cls == InputType.TYPE_CLASS_TEXT && variation in PRIVATE_VARIATIONS) return false
        val hints = listOfNotNull(node.hintText?.toString(), node.viewIdResourceName, node.contentDescription?.toString())
        if (hints.any { h -> SENSITIVE_HINT.containsMatchIn(h) }) return false
        return true
    }

    private fun fieldText(node: AccessibilityNodeInfo): String =
        if (node.isShowingHintText) "" else node.text?.toString().orEmpty()

    private fun keyboardRect(): Rect? = windows.firstOrNull { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD }
        ?.let { Rect().also { r -> it.getBoundsInScreen(r) } }

    // ---------------------------------------------------------------- button

    private fun dp(v: Int) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun dark() = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    private fun showButton(field: Rect, ime: Rect?) {
        val size = dp(44)
        val screenW = resources.displayMetrics.widthPixels
        val screenH = resources.displayMetrics.heightPixels
        // Above the field's right end, left of where Send buttons usually sit; inside the field if there is no room above.
        var x = (field.right - size - dp(56)).coerceIn(dp(8), screenW - size - dp(8))
        var y = field.top - size - dp(6)
        if (y < dp(48)) { y = field.top + (field.height() - size) / 2; x = (field.right - size - dp(8)).coerceAtLeast(dp(8)) }
        // Move up only if a docked keyboard (its top in the lower part of the screen) would cover the button.
        if (ime != null && ime.top > screenH / 3 && Rect(x, y, x + size, y + size).intersect(ime)) y = ime.top - size - dp(8)
        y = y.coerceIn(0, screenH - size)
        val params = buttonParams ?: WindowManager.LayoutParams(
            size, size, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        ).apply { gravity = Gravity.TOP or Gravity.START }
        params.x = x
        params.y = y
        val view = button ?: makeButton().also { button = it }
        try {
            if (view.parent == null) wm.addView(view, params) else wm.updateViewLayout(view, params)
            buttonParams = params
        } catch (_: Exception) { button = null; buttonParams = null }
    }

    private fun makeButton(): View {
        val bg = if (dark()) 0xFF005141.toInt() else 0xFFA2F2D9.toInt()
        val fg = if (dark()) 0xFFA2F2D9.toInt() else 0xFF005141.toInt()
        return FrameLayout(this).apply {
            background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(bg) }
            elevation = dp(4).toFloat()
            contentDescription = getString(R.string.writing_assist_button)
            addView(ImageView(context).apply {
                setImageResource(R.drawable.ms_stylus_note)
                setColorFilter(fg)
            }, FrameLayout.LayoutParams(dp(22), dp(22), Gravity.CENTER))
            setOnClickListener { openAssist() }
            setOnLongClickListener { hideInThisApp(); true }
        }
    }

    private fun hideButton() {
        main.removeCallbacks(evaluate)
        button?.let { if (it.parent != null) try { wm.removeView(it) } catch (_: Exception) { } }
        button = null
        buttonParams = null
    }

    private fun hideInThisApp() {
        val pkg = targetPackage.ifBlank { return }
        prefs.hide(pkg)
        hideButton()
        Toast.makeText(this, getString(R.string.writing_assist_hidden_in_app), Toast.LENGTH_LONG).show()
    }

    private fun openAssist() {
        val node = target ?: return
        node.refresh()
        val text = fieldText(node)
        if (text.isBlank()) {
            Toast.makeText(this, getString(R.string.writing_assist_empty_field), Toast.LENGTH_SHORT).show()
            return
        }
        AssistTarget.set(node, targetPackage, text)
        hideButton()
        startActivity(Intent(this, AssistActivity::class.java)
            .setAction(AssistActivity.ACTION_FIELD)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION or Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS))
    }

    // ---------------------------------------------------------------- writing back

    /**
     * The field to write to: the saved node if it is still live, else the focused editable field
     * of the same app (the saved node goes stale once the sheet covered the app).
     */
    private fun liveField(saved: AccessibilityNodeInfo, pkg: String): AccessibilityNodeInfo? {
        if (saved.refresh() && saved.isEditable) return saved
        val root = rootInActiveWindow ?: return null
        if (root.packageName?.toString() != pkg) return null
        val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: return null
        // Same field only: same view id, or (fields without one, e.g. Compose and web) the same place on
        // screen. Anything else gets the copy fallback, never a write into a different field.
        if (!eligible(focused)) return null
        val id = saved.viewIdResourceName
        if (id != null) return if (focused.viewIdResourceName == id) focused else null
        val before = AssistTarget.bounds ?: return null
        val now = Rect().also { focused.getBoundsInScreen(it) }
        val close = kotlin.math.abs(now.left - before.left) <= dp(4) && kotlin.math.abs(now.top - before.top) <= dp(4) &&
            kotlin.math.abs(now.width() - before.width()) <= dp(4)
        return if (focused.viewIdResourceName == null && close) focused else null
    }

    /** Waits (up to ~1.5 s) for the app to be back in front, then writes; copies as a last resort. */
    fun writeWhenBack(saved: AccessibilityNodeInfo, pkg: String, text: String, attempt: Int = 0, onWritten: (AccessibilityNodeInfo) -> Unit) {
        val node = liveField(saved, pkg)
        when {
            node != null && writeBack(node, text) -> onWritten(node)
            attempt < 6 -> main.postDelayed({ writeWhenBack(saved, pkg, text, attempt + 1, onWritten) }, 250)
            else -> copyFallback(text)
        }
    }

    /** Replaces the field's text; true when the field now holds [text] (or it was pasted). */
    fun writeBack(node: AccessibilityNodeInfo, text: String): Boolean {
        node.refresh()
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }
        if (node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) {
            node.refresh()
            if (node.text?.toString()?.trim() == text.trim()) return true
        }
        // Rich editors and some web fields ignore SET_TEXT: select everything and paste.
        val clipboard = getSystemService(ClipboardManager::class.java) ?: return false
        val previous = clipboard.primaryClip
        val clip = ClipData.newPlainText("PocketAgents", text).apply {
            description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
        }
        clipboard.setPrimaryClip(clip)
        val length = node.text?.length ?: 0
        val select = Bundle().apply {
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, 0)
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, length)
        }
        node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, select)
        val pasted = node.performAction(AccessibilityNodeInfo.ACTION_PASTE)
        main.postDelayed({ try { if (previous != null) clipboard.setPrimaryClip(previous) else clipboard.clearPrimaryClip() } catch (_: Exception) { } }, 1_500)
        return pasted
    }

    fun later(delayMs: Long, block: () -> Unit) { main.postDelayed(block, delayMs) }

    /** Restores [original] only if the field still holds exactly [result] (nothing typed since). */
    fun undo(field: AccessibilityNodeInfo, result: String, original: String) {
        if (!field.refresh() || field.text?.toString()?.trim() != result.trim()) {
            Toast.makeText(this, getString(R.string.writing_assist_undo_changed), Toast.LENGTH_SHORT).show()
            return
        }
        writeBack(field, original)
    }

    /** Last resort when the app accepts neither SET_TEXT nor paste. */
    fun copyFallback(text: String) {
        getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText("PocketAgents", text).apply {
            description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
        })
        Toast.makeText(this, getString(R.string.writing_assist_copied_paste), Toast.LENGTH_LONG).show()
    }

    /** "Replaced · Undo" for [UNDO_MS] over the app, since the sheet is gone by then. */
    fun showUndo(onUndo: () -> Unit) {
        hidePill()
        val dark = dark()
        val view = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), dp(4), dp(4), dp(4))
            background = GradientDrawable().apply { cornerRadius = dp(8).toFloat(); setColor(if (dark) 0xFFDEE4E0.toInt() else 0xFF2B322F.toInt()) }
            elevation = dp(6).toFloat()
            addView(TextView(context).apply {
                text = getString(R.string.writing_assist_replaced)
                setTextColor(if (dark) 0xFF2B322F.toInt() else 0xFFECF2EE.toInt())
                textSize = 14f
            })
            addView(TextView(context).apply {
                text = getString(R.string.writing_assist_undo)
                setTextColor(if (dark) 0xFF0F6B58.toInt() else 0xFF86D6BE.toInt())
                textSize = 14f
                setPadding(dp(16), dp(12), dp(16), dp(12))
                minHeight = dp(48)
                setOnClickListener { hidePill(); onUndo() }
            })
        }
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT,
        ).apply { gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL; y = dp(56) }
        try { wm.addView(view, params); pill = view } catch (_: Exception) { return }
        main.postDelayed({ hidePill() }, UNDO_MS)
    }

    private fun hidePill() {
        pill?.let { if (it.parent != null) try { wm.removeView(it) } catch (_: Exception) { } }
        pill = null
    }

    companion object {
        /** The running service, for [AssistTarget] (same process). */
        @Volatile var instance: WritingAssistService? = null
        private const val DEBOUNCE_MS = 150L
        const val UNDO_MS = 6_000L
        private val PRIVATE_VARIATIONS = setOf(
            InputType.TYPE_TEXT_VARIATION_PASSWORD, InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD,
            InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD, InputType.TYPE_TEXT_VARIATION_URI,
            InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS, InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS,
        )
        /** Whole words only, so "shipping" or "opinion" do not hide the button. */
        internal val SENSITIVE_HINT = Regex(
            "(?i)(^|[^a-z])(password|passcode|passwd|otp|one[- ]time|verification[ _-]?code|pin|cvv|cvc|card[ _-]?number|credit[ _-]?card|iban|security[ _-]?code)([^a-z]|$)",
        )
    }
}

/**
 * The field the floating button was tapped on, kept in memory only until the sheet replaces
 * its text or closes (same process as the service and [AssistActivity]).
 */
object AssistTarget {
    private var node: AccessibilityNodeInfo? = null
    var packageName: String = ""; private set
    var text: String = ""; private set
    /** Where the field was when tapped (identity for fields without a view id). */
    var bounds: Rect? = null; private set

    fun set(node: AccessibilityNodeInfo, pkg: String, text: String) {
        this.node = node
        this.packageName = pkg
        this.text = text
        this.bounds = Rect().also { node.getBoundsInScreen(it) }
    }

    fun clear() { node = null; text = ""; packageName = "" }

    /**
     * Writes [result] into the field once the sheet has closed and the app has focus again
     * (paste needs it), then offers Undo. If nothing can be written, the result is copied.
     */
    fun replaceAfterClose(result: String) {
        val n = node
        val service = WritingAssistService.instance
        val original = text
        val pkg = packageName
        clear()
        if (n == null || service == null) return
        service.later(REPLACE_DELAY_MS) {
            service.writeWhenBack(n, pkg, result) { written -> service.showUndo { service.undo(written, result, original) } }
        }
    }

    private const val REPLACE_DELAY_MS = 350L
}
