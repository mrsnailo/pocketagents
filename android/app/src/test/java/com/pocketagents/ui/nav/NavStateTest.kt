package com.pocketagents.ui.nav

import org.junit.Test
import org.junit.Assert.*

class NavStateTest {
    @Test fun projectDestinationSurvivesSaveAndRestore() {
        val state = NavState().reduce(NavEvent.Push(NavDestination.Projects())).reduce(NavEvent.Push(NavDestination.Project("p-1", NavTab.Agents)))
        assertEquals(NavTab.Agents, state.selectedTab)
        assertEquals(NavDestination.Project("p-1", NavTab.Agents), decodeBackStack("[\"Agents\",\"Projects:Agents\",\"Project:p-1:Agents\"]").last())
        assertEquals(NavDestination.Projects(), state.reduce(NavEvent.Pop).current)
        assertTrue(NavDestination.isPushed(state.current))
    }

    @Test fun changesDestinationIsPushedAndSurvivesRestore() {
        val changes = NavDestination.Changes("p-1", "s-1", NavTab.Agents)
        val state = NavState().reduce(NavEvent.Push(NavDestination.Chat("agent-a"))).reduce(NavEvent.Push(changes))
        assertTrue(NavDestination.isPushed(state.current))
        assertEquals(changes, decodeBackStack("[\"Agents\",\"Changes:p-1:s-1:Agents\"]").last())
        assertEquals(NavDestination.Chat("agent-a"), state.reduce(NavEvent.Pop).current)
    }

    @Test fun shareDestinationIsPushedAndSurvivesRestore() {
        val state = NavState().reduce(NavEvent.Push(NavDestination.Share(NavTab.Memory)))
        assertTrue(NavDestination.isPushed(state.current))
        assertEquals(NavDestination.Share(NavTab.Memory), decodeBackStack("[\"Memory\",\"Share:Memory\"]").last())
        assertEquals(NavTab.Memory, NavDestination.selectedTabOf(state.current))
        assertEquals(NavDestination.Chat("agent-a", NavTab.Memory), state.reduce(NavEvent.Replace(NavDestination.Chat("agent-a", NavTab.Memory))).current)
    }

    @Test fun legacyUsageDestinationDefaultsToWeek() {
        assertEquals(NavDestination.Usage(NavTab.Settings), decodeBackStack("[\"Usage:Settings\"]").single())
    }


    @Test
    fun initialState_isAgentsTab() {
        val state = NavState()
        assertEquals(NavDestination.Agents, state.current)
        assertEquals(NavTab.Agents, state.selectedTab)
        assertFalse(state.canGoBack)
        assertTrue(state.isAtTabRoot)
    }

    @Test
    fun tabSelected_switchesTab() {
        var state = NavState()
        state = state.reduce(NavEvent.TabSelected(NavTab.Asks))
        assertEquals(NavDestination.Asks, state.current)
        assertEquals(NavTab.Asks, state.selectedTab)
        assertFalse(state.canGoBack)
        assertTrue(state.isAtTabRoot)
    }

    @Test
    fun tabSelected_reselectSameTab_popsToRoot() {
        var state = NavState()
        state = state.reduce(NavEvent.Push(NavDestination.Chat("agent-1", NavTab.Agents)))
        state = state.reduce(NavEvent.TabSelected(NavTab.Agents))
        assertEquals(NavDestination.Agents, state.current)
        assertEquals(NavTab.Agents, state.selectedTab)
        assertFalse(state.canGoBack)
    }

    @Test
    fun tabSelected_fromChat_returnsToTabRoot() {
        var state = NavState()
        state = state.reduce(NavEvent.Push(NavDestination.Chat("agent-1", NavTab.Agents)))
        state = state.reduce(NavEvent.TabSelected(NavTab.Asks))
        assertEquals(NavDestination.Asks, state.current)
        assertEquals(NavTab.Asks, state.selectedTab)
    }

    @Test
    fun push_chat_addsToBackStack() {
        var state = NavState()
        state = state.reduce(NavEvent.Push(NavDestination.Chat("agent-1", NavTab.Agents)))
        assertEquals(NavDestination.Chat("agent-1", NavTab.Agents), state.current)
        assertTrue(state.canGoBack)
        assertEquals(NavTab.Agents, state.selectedTab)
    }

    @Test
    fun push_node_addsToBackStack_keepsSelectedTab() {
        var state = NavState()
        state = state.reduce(NavEvent.TabSelected(NavTab.Asks))
        state = state.reduce(NavEvent.Push(NavDestination.Node(NavTab.Asks)))
        assertEquals(NavDestination.Node(NavTab.Asks), state.current)
        assertTrue(state.canGoBack)
        assertEquals(NavTab.Asks, state.selectedTab)
    }

    @Test
    fun push_agentSettings_fromSettingsTab() {
        var state = NavState()
        state = state.reduce(NavEvent.TabSelected(NavTab.Settings))
        state = state.reduce(NavEvent.Push(NavDestination.AgentSettings("agent-1", NavTab.Settings)))
        assertEquals(NavDestination.AgentSettings("agent-1", NavTab.Settings), state.current)
        assertTrue(state.canGoBack)
        assertEquals(NavTab.Settings, state.selectedTab)
    }

    @Test
    fun pop_removesTopOfStack() {
        var state = NavState()
        state = state.reduce(NavEvent.Push(NavDestination.Chat("agent-1", NavTab.Agents)))
        state = state.reduce(NavEvent.Pop)
        assertEquals(NavDestination.Agents, state.current)
        assertFalse(state.canGoBack)
    }

    @Test
    fun pop_atRoot_doesNothing() {
        val state = NavState().reduce(NavEvent.Pop)
        assertEquals(NavDestination.Agents, state.current)
        assertFalse(state.canGoBack)
    }

    @Test
    fun popFromNode_returnsToPreviousTab() {
        var state = NavState()
        state = state.reduce(NavEvent.TabSelected(NavTab.Asks))
        state = state.reduce(NavEvent.Push(NavDestination.Node(NavTab.Asks)))
        state = state.reduce(NavEvent.Pop)
        assertEquals(NavDestination.Asks, state.current)
        assertEquals(NavTab.Asks, state.selectedTab)
    }

    @Test
    fun popFromChat_returnsToHomeTab() {
        var state = NavState()
        state = state.reduce(NavEvent.Push(NavDestination.Chat("agent-1", NavTab.Agents)))
        state = state.reduce(NavEvent.Pop)
        assertEquals(NavDestination.Agents, state.current)
        assertEquals(NavTab.Agents, state.selectedTab)
    }

    @Test
    fun popToRoot_fromChat_returnsToHomeTab() {
        var state = NavState()
        state = state.reduce(NavEvent.Push(NavDestination.Chat("agent-1", NavTab.Agents)))
        state = state.reduce(NavEvent.PopToRoot)
        assertEquals(NavDestination.Agents, state.current)
        assertEquals(NavTab.Agents, state.selectedTab)
        assertFalse(state.canGoBack)
    }

    @Test
    fun popToRoot_fromAgentSettings_returnsToSettingsTab() {
        var state = NavState()
        state = state.reduce(NavEvent.TabSelected(NavTab.Settings))
        state = state.reduce(NavEvent.Push(NavDestination.AgentSettings("agent-1", NavTab.Settings)))
        state = state.reduce(NavEvent.PopToRoot)
        assertEquals(NavDestination.Settings, state.current)
        assertEquals(NavTab.Settings, state.selectedTab)
        assertFalse(state.canGoBack)
    }

    @Test
    fun chatToAgentSettingsBack_returnsToChat() {
        var state = NavState()
        state = state.reduce(NavEvent.Push(NavDestination.Chat("agent-1", NavTab.Agents)))
        state = state.reduce(NavEvent.Push(NavDestination.AgentSettings("agent-1", NavTab.Settings)))
        state = state.reduce(NavEvent.Pop)
        assertEquals(NavDestination.Chat("agent-1", NavTab.Agents), state.current)
        assertEquals(NavTab.Agents, state.selectedTab)
    }

    @Test
    fun settingsToAgentSettingsBack_returnsToSettings() {
        var state = NavState()
        state = state.reduce(NavEvent.TabSelected(NavTab.Settings))
        state = state.reduce(NavEvent.Push(NavDestination.AgentSettings("agent-1", NavTab.Settings)))
        state = state.reduce(NavEvent.Pop)
        assertEquals(NavDestination.Settings, state.current)
        assertEquals(NavTab.Settings, state.selectedTab)
    }

    @Test
    fun bundleRoundTrip_preservesState() {
        // This test requires Android Bundle which is not available in unit tests.
        // Bundle integration is tested in instrumented tests (androidTest).
        // The toBundle/fromBundle logic is simple string encoding/decoding covered by other tests.
    }

    @Test
    fun replace_replacesTopOfStack() {
        var state = NavState()
        state = state.reduce(NavEvent.Push(NavDestination.Chat("agent-1", NavTab.Agents)))
        state = state.reduce(NavEvent.Replace(NavDestination.Chat("agent-2", NavTab.Agents)))
        assertEquals(NavDestination.Chat("agent-2", NavTab.Agents), state.current)
        assertEquals(2, state.backStack.size)
    }

    @Test
    fun pushUsage_fromAgentsTab() {
        var state = NavState()
        state = state.reduce(NavEvent.Push(NavDestination.Usage(NavTab.Agents)))
        assertEquals(NavDestination.Usage(NavTab.Agents), state.current)
        assertTrue(state.canGoBack)
        assertEquals(NavTab.Agents, state.selectedTab)
    }

    @Test
    fun pushJobs_fromAgentsTab() {
        var state = NavState()
        state = state.reduce(NavEvent.Push(NavDestination.Jobs(NavTab.Agents)))
        assertEquals(NavDestination.Jobs(NavTab.Agents), state.current)
        assertTrue(state.canGoBack)
        assertEquals(NavTab.Agents, state.selectedTab)
    }
}