// Minimal newline-delimited fixture for the SDK's string probe and numeric request IDs.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(void) {
  const int legacy = access("legacy", F_OK) == 0;
  char line[65536];
  while (fgets(line, sizeof line, stdin)) {
    char *id = strstr(line, "\"id\":");
    if (!id) continue;
    id += 5;
    int length = (int)strcspn(id, ",}");
    const char *result = "{}";
    char response[512];
    if (strstr(line, "server/discover")) {
      if (legacy) {
        printf("{\"jsonrpc\":\"2.0\",\"id\":%.*s,\"error\":{\"code\":-32601,\"message\":\"Method not found\"}}\n", length, id);
        fflush(stdout);
        continue;
      }
      result = "{\"supportedVersions\":[\"2026-07-28\"],\"capabilities\":{\"tools\":{}},\"_meta\":{\"io.modelcontextprotocol/serverInfo\":{\"name\":\"fixture\",\"version\":\"1\"}},\"resultType\":\"complete\"}";
    } else if (strstr(line, "initialize")) {
      result = "{\"protocolVersion\":\"2025-11-25\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"fixture\",\"version\":\"1\"}}";
    } else if (strstr(line, "tools/list")) {
      result = "{\"ttlMs\":5000,\"cacheScope\":\"private\",\"tools\":[{\"name\":\"runtime\",\"inputSchema\":{\"type\":\"object\"}},{\"name\":\"hold\",\"inputSchema\":{\"type\":\"object\"}}],\"resultType\":\"complete\"}";
    } else if (strstr(line, "\"method\":\"tools/call\"") || strstr(line, "\"method\":\"lexora/view\"")) {
      FILE *log = fopen("calls.jsonl", "a");
      if (log) { fputs(line, log); fclose(log); }
      if (strstr(line, "\"hold\"")) {
        FILE *signal = fopen("in-flight", "w");
        if (signal) fclose(signal);
        continue;
      }
      if (strstr(line, "\"method\":\"lexora/view\"")) {
        if (strstr(line, "\"disconnect\"")) return 0;
        if (strstr(line, "\"image\"")) {
          // Base64 of exactly 4 MiB of zero bytes.
          printf("{\"jsonrpc\":\"2.0\",\"id\":%.*s,\"result\":{\"resultType\":\"complete\",\"data\":{\"image\":\"", length, id);
          char block[4096];
          memset(block, 'A', sizeof block);
          for (int n = 5592406; n > 0; n -= 4096) fwrite(block, 1, n < 4096 ? n : 4096, stdout);
          printf("==\"}}}\n");
          fflush(stdout);
          continue;
        }
        if (strstr(line, "\"invalid\"")) {
          result = "{\"resultType\":\"complete\",\"data\":[\"private-payload\"]}";
        } else {
          snprintf(response, sizeof response, "{%s\"data\":{\"pid\":%d}}", legacy ? "" : "\"resultType\":\"complete\",\"_meta\":{\"secret\":true},", getpid());
          result = response;
        }
      } else {
        snprintf(response, sizeof response, "{\"content\":[{\"type\":\"text\",\"text\":\"%d:%s:%s\"}],\"resultType\":\"complete\"}",
          getpid(), getenv("DISPLAY") ? getenv("DISPLAY") : "missing", getenv("MCP_FIXTURE_SECRET") ? "leaked" : "clean");
        result = response;
      }
    }
    printf("{\"jsonrpc\":\"2.0\",\"id\":%.*s,\"result\":%s}\n", length, id, result);
    fflush(stdout);
  }
  if (access("delay-close", F_OK) == 0) {
    FILE *signal = fopen("closing", "w");
    if (signal) fclose(signal);
    while (access("delay-close", F_OK) == 0) usleep(10000);
  }
  return 0;
}
