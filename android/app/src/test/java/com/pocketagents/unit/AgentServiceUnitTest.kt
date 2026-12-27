package com.pocketagents.unit

import com.pocketagents.agent.AgentService
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

class AgentServiceTest {

    @Test
    fun `AgentService constants are defined`() {
        assertEquals("com.pocketagents.agent.PORT", AgentService.EXTRA_PORT)
        assertEquals("com.pocketagents.agent.TOKEN", AgentService.EXTRA_TOKEN)
    }

    @Test
    fun `AgentService can be instantiated`() {
        val service = AgentService()
        assertNotNull(service)
    }
}
