package com.pocketagents.unit

import com.pocketagents.approvals.ApprovalRequest
import com.pocketagents.supervisor.LifecycleState
import com.pocketagents.ui.home.HomePresentation
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

class HomePresentationTest {

    private val formatter = DateTimeFormatter.ofPattern("HH:mm", Locale.US)

    @Test
    fun detailLinePerLifeState() {
        val nextWake = 1700000000000L
        val formattedTime = Instant.ofEpochMilli(nextWake).atZone(ZoneId.systemDefault()).format(formatter)

        // Asleep with schedule
        val asleepDetail = HomePresentation.detailLineForState(
            state = LifecycleState.ASLEEP,
            nextWakeAt = nextWake,
            scheduleLabel = "inbox triage"
        )
        assertEquals("Next wake at $formattedTime for inbox triage", asleepDetail)

        // Asleep without schedule
        val asleepNoSchedule = HomePresentation.detailLineForState(
            state = LifecycleState.ASLEEP,
            nextWakeAt = null
        )
        assertEquals("No wake scheduled", asleepNoSchedule)

        // Waking
        val wakingDetail = HomePresentation.detailLineForState(LifecycleState.WAKING)
        assertEquals("Mounting memory and attaching tools", wakingDetail)

        // Working with steps
        val workingDetail = HomePresentation.detailLineForState(
            state = LifecycleState.ACTIVE,
            scheduleLabel = "Inbox triage",
            currentStep = 2,
            totalSteps = 4
        )
        assertEquals("Inbox triage, step 2 of 4", workingDetail)

        // Idle with last run
        val lastRun = 1700005000000L
        val lastRunTime = Instant.ofEpochMilli(lastRun).atZone(ZoneId.systemDefault()).format(formatter)
        val idleDetail = HomePresentation.detailLineForState(
            state = LifecycleState.IDLE,
            lastRunAt = lastRun
        )
        assertEquals("Last run at $lastRunTime", idleDetail)

        // Sleeping
        val sleepingDetail = HomePresentation.detailLineForState(LifecycleState.SLEEPING)
        assertEquals("Saving state and releasing memory", sleepingDetail)
    }

    @Test
    fun topAskSelectionOrder() {
        val now = 1000000L

        // Normal write request, no expiry
        val reqNormal1 = ApprovalRequest(
            approvalId = "1",
            taskId = "t1",
            runId = "r1",
            kind = "write",
            summary = "Write file",
            payload = JSONObject(),
            expiresAt = 0L,
            policy = "prompt",
            notify = true
        )

        // Normal write request, with expiry
        val reqNormalWithExpiry = ApprovalRequest(
            approvalId = "2",
            taskId = "t1",
            runId = "r1",
            kind = "write",
            summary = "Write file expiring",
            payload = JSONObject(),
            expiresAt = now + 100000L,
            policy = "prompt",
            notify = true
        )

        // External request without expiry
        val reqExtNoExpiry = ApprovalRequest(
            approvalId = "3",
            taskId = "t1",
            runId = "r1",
            kind = "ext",
            summary = "Call API",
            payload = JSONObject(),
            expiresAt = 0L,
            policy = "prompt",
            notify = true
        )

        // External request with later expiry
        val reqExtWithExpiryLater = ApprovalRequest(
            approvalId = "4",
            taskId = "t1",
            runId = "r1",
            kind = "ext",
            summary = "Expiring Call Later",
            payload = JSONObject(),
            expiresAt = now + 60000L,
            policy = "prompt",
            notify = true
        )

        // External request with earlier expiry
        val reqExtWithExpiryEarlier = ApprovalRequest(
            approvalId = "5",
            taskId = "t1",
            runId = "r1",
            kind = "ext",
            summary = "Expiring Call Sooner",
            payload = JSONObject(),
            expiresAt = now + 30000L,
            policy = "prompt",
            notify = true
        )

        val list = listOf(reqNormal1, reqNormalWithExpiry, reqExtNoExpiry, reqExtWithExpiryLater, reqExtWithExpiryEarlier)

        // Order: ext with expiry first (earlier expiry first: #5, then #4), then ext without expiry (#3), then normal with expiry (#2), then normal without (#1)
        val top = HomePresentation.selectTopAsk(list)
        assertEquals("5", top?.approvalId)

        val top2 = HomePresentation.selectTopAsk(list.filter { it.approvalId != "5" })
        assertEquals("4", top2?.approvalId)

        val top3 = HomePresentation.selectTopAsk(list.filter { it.approvalId != "4" && it.approvalId != "5" })
        assertEquals("3", top3?.approvalId)

        val top4 = HomePresentation.selectTopAsk(list.filter { it.approvalId !in setOf("3", "4", "5") })
        assertEquals("2", top4?.approvalId)

        val top5 = HomePresentation.selectTopAsk(listOf(reqNormal1))
        assertEquals("1", top5?.approvalId)

        assertNull(HomePresentation.selectTopAsk(emptyList()))
    }

    @Test
    fun destructiveAsksCheck() {
        val normalReq = ApprovalRequest(
            approvalId = "1",
            taskId = "t1",
            runId = "r1",
            kind = "write",
            summary = "Safe operation",
            payload = JSONObject(),
            expiresAt = 0L,
            policy = "prompt",
            notify = true
        )
        assertFalse(HomePresentation.isDestructive(normalReq))

        val delByKind = ApprovalRequest(
            approvalId = "2",
            taskId = "t1",
            runId = "r1",
            kind = "del",
            summary = "Delete database",
            payload = JSONObject(),
            expiresAt = 0L,
            policy = "prompt",
            notify = true
        )
        assertTrue(HomePresentation.isDestructive(delByKind))

        val delByRiskTier = ApprovalRequest(
            approvalId = "3",
            taskId = "t1",
            runId = "r1",
            kind = "custom",
            summary = "Drop table",
            payload = JSONObject().put("riskTier", "destructive"),
            expiresAt = 0L,
            policy = "prompt",
            notify = true
        )
        assertTrue(HomePresentation.isDestructive(delByRiskTier))
    }
}
