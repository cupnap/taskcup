package dev.taskcup.ide;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;
import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;

final class TaskcupApi {
    static final String MY_ISSUES = "assignee = currentUser() ORDER BY updated DESC";
    private static final Pattern TOKEN = Pattern.compile("(?:trk|toa)_[A-Za-z0-9_-]{43}");
    private static final Pattern KEY = Pattern.compile("[A-Za-z][A-Za-z0-9_]{1,254}-[1-9][0-9]{0,9}");
    private static final Pattern ID = Pattern.compile("[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}");
    private static final int MAX_BYTES = 1_048_576;
    private static final HttpClient CLIENT = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(5)).followRedirects(HttpClient.Redirect.NEVER).build();

    record Page<T>(List<T> items, String cursor) {}
    record Project(String id, String key, String name) {}
    record Issue(String key, String title, String projectId) {}
    record Current(Issue issue, String statusId) {}
    record Choice(String id, String name) {}
    record Transition(Choice choice, List<String> required) {}
    record Option(Choice choice, String parentId) {}
    record Field(String id, String name, String kind, List<Option> options) {}
    record TransitionForm(String expectedStatusId, String expectedUpdatedAt, List<Field> fields) {}
    record Assignment(Issue issue, String assigneeId) {}
    record Assignees(Page<Choice> page, boolean allowUnassigned) {}
    record Comment(String author, String body) {}
    record Creation(String key, boolean hidden) {}
    record Pull(String title, String repository, String number, URI url) {}

    static final class Failure extends RuntimeException {
        final int status;

        Failure(int status) {
            super("Taskcup request failed");
            this.status = status;
        }
    }

    interface Sender {
        JsonElement send(String method, String path, JsonObject body);
    }

    private final URI origin;
    private final Sender sender;

    TaskcupApi(String address, String token) {
        this.origin = origin(address);
        if (!TOKEN.matcher(token).matches()) throw new Failure(401);
        this.sender = (method, path, body) -> send(CLIENT, origin, token, method, path, body);
    }

    TaskcupApi(String address, Sender sender) {
        this.origin = origin(address);
        this.sender = sender;
    }

    static URI origin(String address) {
        try {
            var uri = URI.create(address.strip());
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null
                || uri.getQuery() != null || uri.getFragment() != null || !List.of("", "/").contains(uri.getPath())
                || uri.getPort() > 65535 || uri.getPort() == 0) throw new Failure(400);
            return URI.create("https://" + uri.getRawAuthority().toLowerCase(Locale.ROOT));
        } catch (IllegalArgumentException exception) {
            throw new Failure(400);
        }
    }

    private static JsonElement send(HttpClient client, URI origin, String token, String method, String path, JsonObject body) {
        var builder = HttpRequest.newBuilder(origin.resolve(path))
            .timeout(Duration.ofSeconds(12))
            .header("Authorization", "Bearer " + token).header("Accept", "application/json");
        if (body != null) builder.header("Content-Type", "application/json");
        var request = builder.method(method, body == null
            ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body.toString())).build();
        var pending = client.sendAsync(request, info -> new BoundedBody());
        try {
            var response = pending.get(12, TimeUnit.SECONDS);
            if (response.statusCode() < 200 || response.statusCode() >= 300) throw new Failure(response.statusCode());
            if (response.statusCode() == 204) return null;
            try {
                return JsonParser.parseString(new String(response.body(), StandardCharsets.UTF_8));
            } catch (RuntimeException exception) {
                throw new Failure(502);
            }
        } catch (ExecutionException exception) {
            if (exception.getCause() instanceof Failure problem) throw problem;
            throw new Failure(503);
        } catch (TimeoutException exception) {
            throw new Failure(503);
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            throw new Failure(503);
        } finally {
            if (!pending.isDone()) pending.cancel(true);
        }
    }

    private static final class BoundedBody implements HttpResponse.BodySubscriber<byte[]> {
        private final ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        private final CompletableFuture<byte[]> result = new CompletableFuture<>();
        private Flow.Subscription subscription;

        @Override public CompletionStage<byte[]> getBody() { return result; }

        @Override
        public void onSubscribe(Flow.Subscription value) {
            subscription = value;
            value.request(1);
        }

        @Override
        public void onNext(List<ByteBuffer> values) {
            for (var value : values) {
                if (value.remaining() > MAX_BYTES - bytes.size()) {
                    subscription.cancel();
                    result.completeExceptionally(new Failure(502));
                    return;
                }
                var chunk = new byte[value.remaining()];
                value.get(chunk);
                bytes.writeBytes(chunk);
            }
            subscription.request(1);
        }

        @Override public void onError(Throwable error) { result.completeExceptionally(error); }

        @Override public void onComplete() { result.complete(bytes.toByteArray()); }
    }

    String issueUrl(String key) {
        return origin + "/browse/" + key(key);
    }

    Page<Project> projects(String cursor) {
        var page = object(sender.send("GET", "/api/projects?limit=20" + cursor(cursor), null));
        return new Page<>(array(page.get("items")).asList().stream().map(item -> {
            var value = object(item);
            return new Project(id(value.get("id")), string(value.get("key")), string(value.get("name")));
        }).toList(), stringOrNull(page.get("nextCursor")));
    }

    Page<Issue> search(String query, String cursor) {
        var q = query.strip();
        if (q.isEmpty() || q.length() > 8192 || q.indexOf('\0') >= 0) throw new Failure(400);
        return issuePage("/api/query/search?limit=20&q=" + encoded(q) + cursor(cursor));
    }

    Page<Issue> textSearch(String query, String cursor) {
        var q = query.strip();
        if (q.isEmpty() || q.length() > 265 || q.indexOf('\0') >= 0) throw new Failure(400);
        return issuePage("/api/issues/search?limit=20&q=" + encoded(q) + cursor(cursor));
    }

    private Page<Issue> issuePage(String path) {
        var page = object(sender.send("GET", path, null));
        return new Page<>(array(page.get("items")).asList().stream().map(TaskcupApi::issue).toList(),
            stringOrNull(page.get("nextCursor")));
    }

    Page<Pull> pulls(String key, String cursor) {
        var page = object(sender.send("GET", issuePath(key) + "/development/request?limit=20" + cursor(cursor), null));
        var items = array(page.get("items")).asList().stream().map(item -> {
            var value = object(item);
            return new Pull(string(value.get("title")), string(object(value.get("repository")).get("name")),
                string(value.get("number")), externalUrl(stringOrNull(value.get("url"))));
        }).toList();
        return new Page<>(items, stringOrNull(page.get("nextCursor")));
    }

    private static URI externalUrl(String value) {
        if (value == null) return null;
        try {
            var url = URI.create(value);
            return "https".equalsIgnoreCase(url.getScheme()) && url.getHost() != null && url.getUserInfo() == null
                ? url : null;
        } catch (IllegalArgumentException exception) {
            return null;
        }
    }

    List<Choice> types(Project project) {
        return array(options(project.id()).get("types")).asList().stream().map(TaskcupApi::object)
            .filter(item -> !bool(item.get("subtask"))).map(TaskcupApi::choice).toList();
    }

    private JsonObject options(String projectId) {
        return object(sender.send("GET", projectPath(projectId) + "/issue-options", null));
    }

    Creation create(Project project, Choice type, String input) {
        String title = input.strip().replaceAll("[\\p{Cc}\\p{Cs}]", " ").strip();
        if (title.isEmpty() || title.length() > 255) throw new Failure(400);
        var payload = new JsonObject();
        payload.addProperty("title", title);
        payload.addProperty("typeId", validId(type.id()));
        var result = object(sender.send("POST", projectPath(project.id()) + "/issues", payload));
        return new Creation(key(string(result.get("key"))), bool(result.get("hiddenBySecurity")));
    }

    Current current(String key) {
        var value = object(sender.send("GET", issuePath(key), null));
        return new Current(issue(value), id(value.get("statusId")));
    }

    Issue find(String key) {
        return issue(sender.send("GET", issuePath(key), null));
    }

    List<Transition> transitions(String key) {
        return array(sender.send("GET", issuePath(key) + "/transitions", null)).asList().stream().map(item -> {
            var value = object(item);
            List<String> required = new ArrayList<>();
            if (value.has("screen") && !value.get("screen").isJsonNull()) {
                array(object(value.get("screen")).get("required")).forEach(field -> required.add(string(field)));
            }
            return new Transition(choice(value), List.copyOf(required));
        }).toList();
    }

    void transition(Current item, Transition target) {
        var payload = new JsonObject();
        payload.addProperty("statusId", validId(target.choice().id()));
        payload.addProperty("expectedStatusId", validId(item.statusId()));
        sender.send("PATCH", issuePath(item.issue().key()), payload);
    }

    TransitionForm transitionForm(String key, Transition target) {
        var value = object(sender.send("GET", issuePath(key) + "/ide/transition-fields?statusId=" + validId(target.choice().id()), null));
        var fields = array(value.get("fields")).asList().stream().map(item -> {
            var field = object(item);
            String id = string(field.get("id"));
            if (!ID.matcher(id).matches() && !Set.of("title", "description", "priorityId", "resolutionId",
                "assigneeId", "dueDate", "labels").contains(id)) throw new Failure(502);
            var choices = array(field.get("options")).asList().stream().map(entry -> {
                var option = object(entry);
                return new Option(choice(option), nullableId(option.get("parentId")));
            }).toList();
            return new Field(id, stringOrNull(field.get("name")), string(field.get("kind")), choices);
        }).toList();
        return new TransitionForm(id(value.get("expectedStatusId")), string(value.get("expectedUpdatedAt")), fields);
    }

    void transition(Current item, Transition target, TransitionForm form, JsonObject values) {
        if (!form.expectedStatusId().equals(item.statusId())) throw new Failure(409);
        var payload = new JsonObject();
        payload.addProperty("statusId", validId(target.choice().id()));
        payload.addProperty("expectedStatusId", validId(form.expectedStatusId()));
        payload.addProperty("expectedUpdatedAt", form.expectedUpdatedAt());
        var fields = new JsonObject();
        var custom = new JsonObject();
        for (var entry : values.entrySet()) {
            if (ID.matcher(entry.getKey()).matches()) custom.add(entry.getKey(), entry.getValue());
            else fields.add(entry.getKey(), entry.getValue());
        }
        if (custom.size() > 0) {
            var extensions = new JsonObject();
            extensions.add("customFields", custom);
            fields.add("extensions", extensions);
        }
        payload.add("fields", fields);
        sender.send("PATCH", issuePath(item.issue().key()) + "/ide/transition", payload);
    }

    Assignment assignment(String key) {
        var value = object(sender.send("GET", issuePath(key), null));
        if (!value.has("assigneeId")) throw new Failure(502);
        return new Assignment(issue(value), nullableId(value.get("assigneeId")));
    }

    Assignees assignees(String key, String name, String cursor, String statusId) {
        String filter = name.strip();
        String query = filter.isEmpty() ? "" : "&q=" + encoded(filter);
        String status = statusId == null ? "" : "&statusId=" + validId(statusId);
        var result = object(sender.send("GET", issuePath(key) + "/ide/assignees?limit=20" + query + status + cursor(cursor), null));
        var page = new Page<>(array(result.get("items")).asList().stream().map(TaskcupApi::object).map(TaskcupApi::choice).toList(),
            stringOrNull(result.get("nextCursor")));
        return new Assignees(page, bool(result.get("allowUnassigned")));
    }

    void assign(Assignment current, String assigneeId) {
        var fields = new JsonObject();
        fields.add("assigneeId", assigneeId == null ? JsonNull.INSTANCE : new JsonPrimitive(validId(assigneeId)));
        fields.add("expectedAssigneeId", current.assigneeId() == null ? JsonNull.INSTANCE
            : new JsonPrimitive(validId(current.assigneeId())));
        sender.send("PATCH", issuePath(current.issue().key()) + "/ide/assignee", fields);
    }

    Page<Choice> references(String projectId, String kind, String cursor) {
        String path = switch (kind) {
            case "user", "users" -> projectPath(projectId) + "/members";
            case "version", "versions" -> projectPath(projectId) + "/versions/options";
            case "group", "groups" -> projectPath(projectId) + "/custom-fields/picker/groups";
            case "project" -> "/api/projects";
            default -> throw new Failure(502);
        };
        var result = object(sender.send("GET", path + "?limit=40" + cursor(cursor), null));
        var options = array(result.get("items")).asList().stream().map(TaskcupApi::object)
            .filter(value -> (!value.has("active") || bool(value.get("active"))) && !bool(value.get("archived")))
            .map(value -> new Choice(id(value.get(value.has("userId") ? "userId" : "id")), string(value.get("name"))))
            .toList();
        return new Page<>(options, stringOrNull(result.get("nextCursor")));
    }

    Page<Comment> comments(String key, String cursor) {
        var result = object(sender.send("GET", issuePath(key) + "/comments?limit=20" + cursor(cursor), null));
        var comments = array(result.get("items")).asList().stream().map(TaskcupApi::object)
            .map(item -> new Comment(string(object(item.get("author")).get("name")), string(item.get("body")))).toList();
        return new Page<>(comments, stringOrNull(result.get("nextCursor")));
    }

    void addComment(Issue issue, String input) {
        String text = input.replace("\r\n", "\n").replace('\r', '\n');
        if (text.isBlank() || text.length() > 20000 || text.codePoints().anyMatch(TaskcupApi::invalidTextCodePoint))
            throw new Failure(400);
        var settings = object(sender.send("GET", issuePath(issue.key()) + "/ide/comment-renderer", null));
        String renderer = string(settings.get("renderer"));
        var fields = new JsonObject();
        if (renderer.equals("rich")) fields.add("body", commentDocument(text));
        else if (renderer.equals("plain")) fields.addProperty("body", text);
        else throw new Failure(502);
        sender.send("POST", issuePath(issue.key()) + "/comments", fields);
    }

    private static JsonObject commentDocument(String text) {
        var document = new JsonObject();
        document.addProperty("type", "doc");
        document.addProperty("version", 1);
        var blocks = new JsonArray();
        int nodes = 1;
        for (String line : text.split("\n", -1)) {
            var block = new JsonObject();
            block.addProperty("type", "paragraph");
            nodes++;
            if (!line.isEmpty()) {
                nodes++;
                var content = new JsonArray();
                var paragraph = new JsonObject();
                paragraph.addProperty("type", "text");
                paragraph.addProperty("text", line);
                content.add(paragraph);
                block.add("content", content);
            }
            if (nodes > 10000) throw new Failure(400);
            blocks.add(block);
        }
        document.add("content", blocks);
        return document;
    }

    static boolean invalidTextCodePoint(int value) {
        return value == 0 || (value >= 0xD800 && value <= 0xDFFF);
    }

    static String branchName(Issue item) {
        String key = key(item.key());
        String slug = item.title().toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]+", "-").replaceAll("^-|-$", "");
        slug = slug.substring(0, Math.min(slug.length(), Math.max(0, 100 - key.length()))).replaceAll("-$", "");
        return slug.isEmpty() ? key : key + "-" + slug;
    }

    private static Issue issue(JsonElement data) {
        var item = object(data);
        return new Issue(key(string(item.get("key"))), string(item.get("title")), id(item.get("projectId")));
    }

    private static Choice choice(JsonObject item) {
        return new Choice(id(item.get("id")), string(item.get("name")));
    }

    private static String id(JsonElement value) {
        String id = string(value);
        if (!ID.matcher(id).matches()) throw new Failure(502);
        return id;
    }

    private static String nullableId(JsonElement value) {
        return value == null || value.isJsonNull() ? null : id(value);
    }

    private static String validId(String value) {
        if (!ID.matcher(value).matches()) throw new Failure(400);
        return value;
    }

    private static String key(String value) {
        String key = value.strip().toUpperCase(Locale.ROOT);
        if (!KEY.matcher(key).matches() || Long.parseLong(key.substring(key.lastIndexOf('-') + 1)) > 2147483647)
            throw new Failure(400);
        return key;
    }

    private static String projectPath(String id) {
        return "/api/projects/" + validId(id);
    }

    private static String issuePath(String key) {
        return "/api/issues/" + key(key);
    }

    private static String encoded(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }

    private static String cursor(String value) {
        return value == null ? "" : "&cursor=" + encoded(value);
    }

    private static JsonObject object(JsonElement value) {
        if (value == null || !value.isJsonObject()) throw new Failure(502);
        return value.getAsJsonObject();
    }

    private static JsonArray array(JsonElement value) {
        if (value == null || !value.isJsonArray()) throw new Failure(502);
        return value.getAsJsonArray();
    }

    private static boolean bool(JsonElement value) {
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isBoolean() && value.getAsBoolean();
    }

    private static String string(JsonElement value) {
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString()) throw new Failure(502);
        return value.getAsString();
    }

    private static String stringOrNull(JsonElement value) {
        return value == null || value.isJsonNull() ? null : string(value);
    }
}
