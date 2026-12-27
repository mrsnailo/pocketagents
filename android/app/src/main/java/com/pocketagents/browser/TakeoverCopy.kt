package com.pocketagents.browser

/** Owner-facing copy for "the agent needs you in the browser" (design §6.1/§6.2). */
object TakeoverCopy {
    /** "Log in", "Solve the CAPTCHA"… for a takeover reason; null for unknown/blank. */
    fun action(reason: String?): String? = when (reason?.lowercase()) {
        "login" -> "Log in"
        "captcha" -> "Solve the CAPTCHA"
        "2fa" -> "Enter the verification code"
        "consent" -> "Answer the consent prompt"
        "payment" -> "Complete the payment"
        else -> null
    }

    /** Short status word for the chat card ("Needs you: login"). */
    fun reasonWord(reason: String?): String? = when (reason?.lowercase()) {
        "login" -> "login"
        "captcha" -> "CAPTCHA"
        "2fa" -> "verification code"
        "consent" -> "consent"
        "payment" -> "payment"
        null, "", "other", "agent_request", "auth_wall" -> null
        else -> reason
    }

    /** Live-view banner: "Research Scout needs you: Log in on example.com". */
    fun banner(agentName: String?, reason: String?, message: String?, domain: String?): String {
        val agent = agentName?.takeIf { it.isNotBlank() } ?: "The agent"
        val what = action(reason) ?: message?.takeIf { it.isNotBlank() }?.take(120) ?: "Take over to continue"
        val where = domain?.takeIf { it.isNotBlank() }?.let { " on $it" }.orEmpty()
        return "$agent needs you: $what$where"
    }

    /** Notification title and text: "<Agent> needs you in the browser — <reason> on <domain>". */
    fun notification(agentName: String?, reason: String?, message: String?, domain: String?): Pair<String, String> {
        val agent = agentName?.takeIf { it.isNotBlank() } ?: "Your agent"
        val what = action(reason) ?: message?.takeIf { it.isNotBlank() }?.take(120) ?: "Take over to continue"
        val where = domain?.takeIf { it.isNotBlank() }?.let { " on $it" }.orEmpty()
        return "$agent needs you in the browser" to "$what$where"
    }
}
