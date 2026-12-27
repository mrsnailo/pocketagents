package com.pocketagents.browser

import org.json.JSONObject

/**
 * Delivers exactly one result to [callback]: the first [answer], or [onExpire]'s result once
 * [deadlineMs] passes without one. Later answers are dropped.
 */
internal class OneAnswer(
    scheduler: DelayScheduler,
    deadlineMs: Long,
    private val callback: ResultCallback,
    onExpire: () -> BrowserResult,
) {
    var done = false
        private set
    private val cancel: () -> Unit = scheduler.schedule(deadlineMs) {
        if (!done) {
            done = true
            callback(onExpire())
        }
    }

    fun answer(result: BrowserResult) {
        if (done) return
        done = true
        cancel()
        callback(result)
    }
}

/**
 * Ask the page a side-effect-free question that may never be answered (WebView drops
 * `evaluateJavascript` answers while a document is being replaced, and a stuck page never
 * answers). Each of [attempts] asks gets [timeoutMs]; the first answer from any ask wins,
 * otherwise [onGiveUp] runs once. Never use this for a script that changes the page.
 */
internal fun askWithRetry(
    scheduler: DelayScheduler,
    timeoutMs: Long,
    attempts: Int,
    ask: (reply: (String?) -> Unit) -> Unit,
    onAnswer: (String?) -> Unit,
    onGiveUp: () -> Unit,
) {
    var settled = false
    var asked = 0
    fun next() {
        val attempt = ++asked
        scheduler.schedule(timeoutMs) {
            if (settled || asked != attempt) return@schedule
            if (attempt < attempts) {
                next()
            } else {
                settled = true
                onGiveUp()
            }
        }
        ask { raw ->
            if (settled) return@ask
            settled = true
            onAnswer(raw)
        }
    }
    next()
}

/** How far an act got before its page stopped answering. */
internal enum class ActStage {
    /** The act script was never sent: nothing happened on the page. */
    NOT_STARTED,
    /** The act script was sent but its answer never came: it may or may not have run. */
    SENT,
    /** The act ran; the page then did not settle or let itself be read. */
    RAN,
}

/** Tracks one act: its stage, and a single answer that reports PAGE_UNRESPONSIVE at the deadline. */
internal class ActGuard(
    scheduler: DelayScheduler,
    deadlineMs: Long,
    private val actionId: String,
    callback: ResultCallback,
) {
    var stage = ActStage.NOT_STARTED
    private val reply = OneAnswer(scheduler, deadlineMs, callback) { pageUnresponsive(actionId, stage) }
    val done: Boolean get() = reply.done

    fun answer(result: BrowserResult) = reply.answer(result)

    /** Give up now (the page is not answering) with what is known about the act. */
    fun unresponsive() = reply.answer(pageUnresponsive(actionId, stage))

    companion object {
        fun pageUnresponsive(actionId: String, stage: ActStage): BrowserResult = BrowserResult(
            actionId = actionId,
            ok = false,
            error = "PAGE_UNRESPONSIVE",
            resultJson = JSONObject()
                .put("detail", unresponsiveDetail(stage))
                .put("ran", when (stage) { ActStage.NOT_STARTED -> "no"; ActStage.SENT -> "unknown"; ActStage.RAN -> "yes" }),
            status = "error",
        )

        fun unresponsiveDetail(stage: ActStage): String = when (stage) {
            ActStage.NOT_STARTED -> "the page did not answer, so the action did not run"
            ActStage.SENT -> "the page stopped answering while the action was sent, so it may or may not have run; take a browser_snapshot to check before repeating it"
            ActStage.RAN -> "the action ran, but the page then did not finish loading or answer; take a browser_snapshot to see the result instead of repeating the action"
        }
    }
}
