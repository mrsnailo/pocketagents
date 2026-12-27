package com.pocketagents.ui.home

import android.content.Context
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.pocketagents.R
import com.pocketagents.supervisor.LifecycleState
import com.pocketagents.ui.AgentAvatarBadge
import com.pocketagents.ui.AgentItem
import com.pocketagents.ui.avatarFor
import com.pocketagents.ui.components.NodeShape
import com.pocketagents.ui.components.PaButton
import com.pocketagents.ui.components.PaButtonKind
import com.pocketagents.ui.components.PaListGroup
import com.pocketagents.ui.components.PaListItem

/** First run (R5): shown once, before Home, while nothing has been sent from this phone. */
class FirstRunPrefs(context: Context) {
    private val prefs = context.getSharedPreferences("first_run", Context.MODE_PRIVATE)
    var done: Boolean
        get() = prefs.getBoolean("done", false)
        set(value) { prefs.edit().putBoolean("done", value).apply() }
}

object FirstRun {
    val QUESTIONS = listOf("What can you help me with?", "What happened in tech news this week?", "Explain how compound interest works")

    /** The agent suggested first: one that can search the web, else the first that is on. */
    fun suggestedAgent(agents: List<AgentItem>): AgentItem? =
        agents.filter { it.enabled }.let { live -> live.firstOrNull { it.id == "agent-research" } ?: live.firstOrNull { it.configJson.contains("web_search") } ?: live.firstOrNull() }

    /** Show the welcome only on a phone that never sent a message and has agents to offer. */
    fun shouldShow(done: Boolean, hasSentBefore: Boolean, agents: List<AgentItem>): Boolean =
        !done && !hasSentBefore && agents.any { it.enabled }
}

@Composable
fun FirstRunScreen(
    agents: List<AgentItem>,
    onStart: (agentId: String, question: String) -> Unit,
    onHaveKey: () -> Unit,
    reducedMotion: Boolean? = null,
    modifier: Modifier = Modifier,
) {
    val live = agents.filter { it.enabled }
    var picked by rememberSaveable { mutableStateOf(FirstRun.suggestedAgent(agents)?.id) }
    var question by rememberSaveable { mutableIntStateOf(0) }
    Surface(color = MaterialTheme.colorScheme.background, modifier = modifier.fillMaxSize()) {
        Column(
            Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)
                .verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            NodeShape(state = LifecycleState.IDLE, size = 96.dp, reducedMotion = reducedMotion,
                modifier = Modifier.size(96.dp).align(Alignment.CenterHorizontally))
            Text("Your agents live on this phone", style = MaterialTheme.typography.headlineLarge,
                color = MaterialTheme.colorScheme.onSurface, modifier = Modifier.semantics { heading() })
            val points = listOf(
                Triple(R.drawable.ms_bolt, "Free models answer now", "Add your own key later for stronger ones"),
                Triple(R.drawable.ms_lock, "Keys and chats stay here", "Messages go only to the models and tools you use"),
                Triple(R.drawable.ms_front_hand, "Agents ask first", "Before they send, delete or install anything"),
            )
            PaListGroup {
                points.forEachIndexed { i, (icon, title, line) ->
                    PaListItem(headline = title, supporting = line, index = i, count = points.size,
                        leading = { Icon(painterResource(icon), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) })
                }
            }
            Text("Your first agent", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
            PaListGroup {
                live.forEachIndexed { i, agent ->
                    PaListItem(
                        headline = agent.name,
                        supporting = agent.description.takeIf { it.isNotBlank() },
                        index = i,
                        count = live.size,
                        leading = { AgentAvatarBadge(avatarFor(agent), 40.dp) },
                        trailing = if (picked == agent.id) ({
                            Icon(painterResource(R.drawable.ms_check_circle), contentDescription = "Selected", tint = MaterialTheme.colorScheme.primary)
                        }) else null,
                        onClick = { picked = agent.id },
                    )
                }
            }
            Text("Ask something", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                FirstRun.QUESTIONS.forEachIndexed { i, q ->
                    FilterChip(selected = question == i, onClick = { question = i }, label = { Text(q) },
                        leadingIcon = if (question == i) ({ Icon(painterResource(R.drawable.ms_check), contentDescription = null) }) else null)
                }
            }
            Spacer(Modifier.height(8.dp))
            PaButton(
                label = "Start free",
                kind = PaButtonKind.FILLED,
                onClick = { picked?.let { id -> onStart(id, FirstRun.QUESTIONS[question]) } },
                enabled = picked != null,
                modifier = Modifier.fillMaxWidth(),
            )
            TextButton(onClick = onHaveKey, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("I have an API key") }
            Text(
                "Apps, mail and calendar can wait. An agent asks when a task needs them.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}
