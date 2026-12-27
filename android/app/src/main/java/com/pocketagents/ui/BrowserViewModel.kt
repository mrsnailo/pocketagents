package com.pocketagents.ui

import android.content.Context
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.pocketagents.bridge.BridgeClient
import com.pocketagents.supervisor.SupervisorService
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * ViewModel for the Browser screen (live view of agent-driven WebView).
 * Receives browser events and mode changes from the bridge, exposes UI state for [BrowserScreen].
 */
class BrowserViewModel private constructor(
    private var bridgeClient: BridgeClient?,
    private val taskId: String,
    private val onWake: () -> Unit,
    private val context: Context?,
) : ViewModel() {

    private var _uiState = BrowserUiState()
    val uiState: BrowserUiState
        get() = _uiState

    private val observers = mutableListOf<(BrowserUiState) -> Unit>()

    init {
        connect()
    }

    fun observeState(onChange: (BrowserUiState) -> Unit) {
        observers.add(onChange)
        onChange(_uiState)
    }

    private fun connect() {
        // Bridge connection is managed by ChatViewModel; we just observe frames
        // The actual bridge frames are received via ChatViewModel's connection
        // This ViewModel is created with an existing bridgeClient reference
    }

    fun onBridgeFrame(type: String, payload: JSONObject) {
        when (type) {
            "browser.mode" -> {
                val frameTaskId = payload.optString("taskId", "")
                if (frameTaskId == taskId) {
                    val mode = payload.optString("mode", "AGENT")
                    val reason = payload.optString("reason", "")
                    val note = payload.optString("note", "")
                    _uiState = _uiState.copy(
                        mode = BrowserMode.valueOf(mode),
                        reason = reason,
                        ownerNote = note,
                    )
                    notifyObservers()
                }
            }
            "browser.event" -> {
                val frameTaskId = payload.optString("taskId", "")
                if (frameTaskId == taskId) {
                    val eventType = payload.optString("type", "")
                    val url = payload.optString("url", "")
                    val detail = payload.optString("detail", "")
                    _uiState = _uiState.copy(
                        lastEventType = eventType,
                        lastEventUrl = url,
                        lastEventDetail = detail,
                    )
                    notifyObservers()
                }
            }
            "browser.result" -> {
                val actionId = payload.optString("actionId", "")
                val ok = payload.optBoolean("ok", false)
                val error = payload.optString("error", "")
                val status = payload.optString("status", "")
                // Handle result if needed
            }
        }
    }

    /** Called when owner taps "Take over" button. */
    fun onTakeOver() {
        bridgeClient?.send("browser.mode", JSONObject().apply {
            put("taskId", taskId)
            put("mode", "HUMAN")
            put("reason", "owner")
            put("at", System.currentTimeMillis())
        })
    }

    /** Called when owner taps "Hand back" button. */
    fun onHandBack(note: String? = null) {
        bridgeClient?.send("browser.mode", JSONObject().apply {
            put("taskId", taskId)
            put("mode", "AGENT")
            put("reason", "hand_back")
            put("note", note ?: "")
            put("at", System.currentTimeMillis())
        })
    }

    /** Called when owner taps "Stop" button. */
    fun onStop() {
        bridgeClient?.send("browser.action", JSONObject().apply {
            put("actionId", java.util.UUID.randomUUID().toString())
            put("action", "close")
            put("taskId", taskId)
        })
    }

    private fun notifyObservers() {
        for (observer in observers) observer(_uiState)
    }

    companion object {
        fun create(
            bridgeClient: BridgeClient?,
            taskId: String,
            onWake: () -> Unit,
            context: Context?,
        ): BrowserViewModel {
            return BrowserViewModel(bridgeClient, taskId, onWake, context)
        }
    }
}

data class BrowserUiState(
    val mode: BrowserMode = BrowserMode.AGENT,
    val reason: String = "",
    val ownerNote: String = "",
    val lastEventType: String = "",
    val lastEventUrl: String = "",
    val lastEventDetail: String = "",
)

enum class BrowserMode { AGENT, HUMAN, PAUSED, CLOSED }