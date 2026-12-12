package com.deepseek.harness.android.net

import com.deepseek.harness.android.ssh.RemoteService
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

class HttpProbeTest {
    private val loginPage =
        """<div id="qr-notice" hidden></div><script>document.querySelector("dsh-device-pairing")</script>"""

    @Test
    fun recognizesHarnessLoginResponses() {
        val liveLogin = HttpProbe.Result(up = true, isDsh = true, needsAuth = true)
        val unrelated = HttpProbe.Result(up = true, isDsh = false)
        withResponse(401, loginPage) { port ->
            assertEquals(liveLogin, HttpProbe.probe("http://127.0.0.1:$port/"))
        }
        withResponse(401, "dsh web authentication required") { port ->
            assertEquals(liveLogin, HttpProbe.probe("http://127.0.0.1:$port/"))
        }
        withResponse(401, "Unauthorized") { port ->
            assertEquals(unrelated, HttpProbe.probe("http://127.0.0.1:$port/"))
        }
        withResponse(200, loginPage) { port ->
            assertEquals(unrelated, HttpProbe.probe("http://127.0.0.1:$port/"))
        }
    }

    @Test
    fun sshProbeRecognizesCurrentLoginPage() {
        assumeTrue(File("/bin/sh").canExecute())
        assumeTrue(ProcessBuilder("/bin/sh", "-c", "command -v curl").start().waitFor() == 0)

        withResponse(401, loginPage) { port ->
            assertEquals("1", runSshProbe(port))
        }
        withResponse(401, "Unauthorized") { port ->
            assertEquals("0", runSshProbe(port))
        }
        withResponse(200, loginPage) { port ->
            assertEquals("0", runSshProbe(port))
        }
    }

    private fun runSshProbe(port: Int): String {
        val probe = ProcessBuilder("/bin/sh", "-c", RemoteService.probeCommand(port)).start()
        val output = probe.inputStream.bufferedReader().use { it.readText().trim() }
        assertEquals(0, probe.waitFor())
        return output
    }

    private fun withResponse(status: Int, body: String, check: (Int) -> Unit) {
        ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
            server.soTimeout = 5_000
            val response = CompletableFuture.runAsync {
                server.accept().use { socket ->
                    socket.soTimeout = 5_000
                    val request = socket.getInputStream().bufferedReader()
                    while (!request.readLine().isNullOrEmpty()) {
                        // Read through the end of the request headers.
                    }
                    val bytes = body.toByteArray()
                    val reason = if (status == 401) "Unauthorized" else "OK"
                    val headers = "HTTP/1.1 $status $reason\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                    val output = socket.getOutputStream()
                    output.write(headers.toByteArray())
                    output.write(bytes)
                }
            }
            check(server.localPort)
            response.get(5, TimeUnit.SECONDS)
        }
    }
}
