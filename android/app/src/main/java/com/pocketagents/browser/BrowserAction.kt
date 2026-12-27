package com.pocketagents.browser

import org.json.JSONObject

data class BrowserAction(
    val actionId: String,
    val action: String, // 'open' | 'navigate' | 'snapshot' | 'act' | 'wait' | 'screenshot' | 'close' | 'tab' | 'mode' | 'extract' | 'click' | 'fill' | 'eval'
    val taskId: String? = null,
    val url: String? = null,
    val ref: String? = null,
    val kind: String? = null, // for action === 'act': 'click' | 'fill' | 'select' | 'check' | 'press' | 'scroll'
    val value: String? = null,
    val selector: String? = null,
    val snapshotId: String? = null,
    val options: JSONObject? = null,
    val needsApproval: Boolean = false,
    val visible: Boolean = false,
    val timeoutMs: Long = 30_000,
    val approvalId: String? = null,
)

data class BrowserResult(
    val actionId: String,
    val ok: Boolean,
    val resultText: String? = null,
    val resultJson: Any? = null,
    val error: String? = null,
    val status: String = "ok", // 'ok' | 'waiting_browser' | 'waiting_approval' | 'waiting_owner' | 'timeout' | 'error'
)

object BrowserActionKinds {
    const val OPEN = "open"
    const val NAVIGATE = "navigate"
    const val SNAPSHOT = "snapshot"
    const val ACT = "act"
    const val WAIT = "wait"
    const val SCREENSHOT = "screenshot"
    const val CLOSE = "close"
    const val MODE = "mode"
    const val EXTRACT = "extract"
    const val CLICK = "click"
    const val FILL = "fill"
    const val EVAL = "eval"
    /** Tab ops on a task: `options.op` = new | switch | close | list (`options.tabId`, optional `url`). */
    const val TAB = "tab"
}

object ActKinds {
    const val CLICK = "click"
    const val FILL = "fill"
    const val SELECT = "select"
    const val CHECK = "check"
    const val PRESS = "press"
    const val SCROLL = "scroll"
}

object BrowserResultStatus {
    const val OK = "ok"
    const val WAITING_BROWSER = "waiting_browser"
    const val WAITING_APPROVAL = "waiting_approval"
    const val WAITING_OWNER = "waiting_owner"
    const val TIMEOUT = "timeout"
    const val ERROR = "error"
}

object BrowserErrorCodes {
    const val APPROVAL_REQUIRED = "APPROVAL_REQUIRED"
    const val APPROVAL_INVALID_OR_NOT_APPROVED = "APPROVAL_INVALID_OR_NOT_APPROVED"
    const val APPROVAL_EXPIRED = "APPROVAL_EXPIRED"
    const val REJECTED = "REJECTED"
    const val TASK_NOT_FOUND = "TASK_NOT_FOUND"
    const val TASK_EXPIRED = "TASK_EXPIRED"
    const val TASK_CLOSED = "TASK_CLOSED"
    const val TASK_LIMIT = "TASK_LIMIT"
    const val OUT_OF_SCOPE = "OUT_OF_SCOPE"
    const val URL_REQUIRED = "URL_REQUIRED"
    const val URL_INVALID = "URL_INVALID"
    const val HTTP_BLOCKED = "HTTP_BLOCKED"
    const val SCHEME_BLOCKED = "SCHEME_BLOCKED"
    const val NO_PAGE = "NO_PAGE"
    const val LOAD_FAILED = "LOAD_FAILED"
    const val TIMEOUT = "TIMEOUT"
    const val STALE_REF = "STALE_REF"
    const val REF_NOT_FOUND = "REF_NOT_FOUND"
    const val NOT_INTERACTABLE = "NOT_INTERACTABLE"
    const val SENSITIVE_FIELD = "SENSITIVE_FIELD"
    const val COMMIT_REQUIRES_APPROVAL = "COMMIT_REQUIRES_APPROVAL"
    const val TAKEOVER_ACTIVE = "TAKEOVER_ACTIVE"
    const val TAKEOVER_TIMEOUT = "TAKEOVER_TIMEOUT"
    const val EVAL_DISABLED = "EVAL_DISABLED"
    const val UNSUPPORTED_ACTION = "UNSUPPORTED_ACTION"
    const val BROWSER_HOST_GONE = "BROWSER_HOST_GONE"
    const val BROWSER_CLOSED = "BROWSER_CLOSED"
    const val RENDERER_GONE = "RENDERER_GONE"
    const val NEEDS_BROWSER = "NEEDS_BROWSER"
    const val DOWNLOAD_BLOCKED = "DOWNLOAD_BLOCKED"
    const val SPACE_UNSUPPORTED = "SPACE_UNSUPPORTED"
    const val SNAPSHOT_FAILED = "SNAPSHOT_FAILED"
    const val SCREENSHOT_FAILED = "SCREENSHOT_FAILED"
    const val SELECTOR_NOT_FOUND = "SELECTOR_NOT_FOUND"
    const val TEXT_NOT_FOUND = "TEXT_NOT_FOUND"
    const val AMBIGUOUS_TEXT = "AMBIGUOUS_TEXT"
    const val TAB_LIMIT = "TAB_LIMIT"
    const val TAB_NOT_FOUND = "TAB_NOT_FOUND"
    const val TAB_CLOSED = "TAB_CLOSED"
    const val LAST_TAB = "LAST_TAB"
    const val TAB_IN_LIVE_VIEW = "TAB_IN_LIVE_VIEW"
}