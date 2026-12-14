package dev.taskcup.ide;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.actionSystem.ActionManager;
import com.intellij.testFramework.fixtures.BasePlatformTestCase;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

public final class TaskcupPluginTest extends BasePlatformTestCase {
    private static final String PROJECT = "37001ac2-48d3-4b86-b4a2-0f3030a6fe91";
    private static final String TYPE = "fa45372b-d318-483f-b9d2-5562e9f0b93c";
    private static final String OPEN = "b4849b75-9a19-4381-8595-4134ba5e5ae6";
    private static final String DONE = "bfb5bc5e-e761-4636-9f80-2e8be0979c1b";
    private static final String ORIGIN = "https://taskcup.example.test";
    private static final String UPDATED = "2026-03-19T13:01:02.321001Z";
    private static final String ISSUE = """
        {"key":"SHIP-38","title":"Сбой доставки ../ $(touch unsafe)","projectId":"%s","statusId":"%s","assigneeId":null}
        """.formatted(PROJECT, OPEN);

    public void testNativeActionsForTaskcupIssueWorkflow() {
        for (String action : new String[]{"Connect", "Disconnect", "MyIssues", "Tql", "TextSearch", "Find", "Create",
            "Transition", "Assign", "Comments", "Branch", "PullRequests"}) {
            assertNotNull("Taskcup " + action + " is available from the IDE action system",
                ActionManager.getInstance().getAction("Taskcup." + action));
        }
    }

    public void testNativeTaskcupProtocolSuppliesTheConfiguredRequiredValues() {
        String field = "55e72032-3428-4013-ab10-69448d8ead2f";
        String person = "431671d6-2111-4d81-88b6-2a14b8664e3e";
        var requests = new ArrayList<Request>();
        var api = new TaskcupApi(ORIGIN, (method,path,body) -> {
            requests.add(new Request(method, URLDecoder.decode(path, StandardCharsets.UTF_8), body));
            String fixture = switch (URI.create(path).getPath()) {
                case "/api/issues/SHIP-38", "/api/issues/SHIP-38/ide/transition", "/api/issues/SHIP-38/ide/assignee" -> ISSUE;
                case "/api/issues/SHIP-38/transitions" -> """
                    [{"id":"%s","name":"Готово","screen":{"required":["%s","dueDate"]}}]
                    """.formatted(DONE, field);
                case "/api/issues/SHIP-38/ide/transition-fields" -> """
                    {"expectedStatusId":"%s","expectedUpdatedAt":"%s","fields":[
                        {"id":"%s","name":"Основание решения","kind":"text","options":[]},
                        {"id":"dueDate","name":null,"kind":"date","options":[]}
                    ]}
                    """.formatted(OPEN, UPDATED, field);
                case "/api/issues/SHIP-38/ide/assignees" -> """
                    {"items":[{"id":"%s","name":"Оператор Красок"}],"nextCursor":null,"allowUnassigned":true}
                    """.formatted(person);
                case "/api/issues/SHIP-38/comments" -> page("""
                    {"author":{"name":"Оператор Красок"},"body":"Партия принята"}
                    """, "comments/later");
                case "/api/issues/SHIP-38/ide/comment-renderer" -> "{\"renderer\":\"rich\"}";
                default -> throw new AssertionError("Unexpected Taskcup route " + path);
            };
            return JsonParser.parseString(fixture);
        });
        var current = api.current("SHIP-38");
        var transition = api.transitions(current.issue().key()).getFirst();
        var form = api.transitionForm(current.issue().key(), transition);
        assertTrue(requests.getLast().url.endsWith("statusId=" + DONE));
        assertEquals("Основание решения", form.fields().getFirst().name());
        assertNull(TaskcupForms.fieldValue(form.fields().getLast(), "2026-02-30"));
        var fields = new JsonObject();
        fields.add(field, TaskcupForms.fieldValue(form.fields().getFirst(), "Подтверждена приёмка партии"));
        fields.add("dueDate", TaskcupForms.fieldValue(form.fields().getLast(), "2026-12-01"));
        api.transition(current, transition, form, fields);
        var changed = requests.getLast();
        assertEquals("PATCH", changed.method);
        assertTrue(changed.url.endsWith("/ide/transition"));
        assertEquals(DONE, changed.body.get("statusId").getAsString());
        assertEquals(UPDATED, changed.body.get("expectedUpdatedAt").getAsString());
        var supplied = changed.body.getAsJsonObject("fields");
        assertEquals("2026-12-01", supplied.get("dueDate").getAsString());
        assertEquals("Подтверждена приёмка партии",
            supplied.getAsJsonObject("extensions").getAsJsonObject("customFields").get(field).getAsString());
        var assignment = api.assignment("SHIP-38");
        var assignees = api.assignees("SHIP-38", "Анна", null, null);
        assertTrue(assignees.allowUnassigned());
        assertTrue(requests.getLast().url.endsWith("q=Анна"));
        api.assign(assignment, assignees.page().items().getFirst().id());
        assertTrue(requests.getLast().body.get("expectedAssigneeId").isJsonNull());
        assertEquals(person, requests.getLast().body.get("assigneeId").getAsString());
        assertEquals("Партия принята", api.comments("SHIP-38", null).items().getFirst().body());
        api.addComment(current.issue(), "Сверка завершена\nКод *без форматирования*");
        var added = requests.getLast();
        assertEquals("POST", added.method);
        assertTrue(added.url.endsWith("/comments"));
        var document = added.body.getAsJsonObject("body");
        var lines = document.getAsJsonArray("content");
        assertEquals("Код *без форматирования*",
            lines.get(1).getAsJsonObject().getAsJsonArray("content").get(0).getAsJsonObject().get("text").getAsString());
    }

    public void testNativeTaskcupProtocolSupportsMyIssuesTqlCreationAndStatusPreconditions() {
        var requests = new ArrayList<Request>();
        var api = new TaskcupApi(ORIGIN, (method,path,body) -> {
            requests.add(new Request(method, URLDecoder.decode(path, StandardCharsets.UTF_8), body));
            String reply = switch (URI.create(path).getPath()) {
                case "/api/projects" -> page("""
                    {"id":"%s","key":"SHIP","name":"Команда доставки"}
                    """.formatted(PROJECT), "page/project");
                case "/api/query/search" -> page(ISSUE, "page/issue");
                case "/api/projects/" + PROJECT + "/issue-options" ->
                    """
                    {"types":[{"id":"%s","name":"Ошибка","subtask":false},{"id":"%s","name":"Подзадача","subtask":true}]}
                    """.formatted(TYPE,DONE);
                case "/api/projects/" + PROJECT + "/issues" -> "{\"key\":\"SHIP-39\"}";
                case "/api/issues/SHIP-38" -> ISSUE;
                case "/api/issues/SHIP-38/transitions" ->
                    "[{\"id\": \"" + DONE + "\",\"name\":\"Готово\"}]";
                default -> throw new AssertionError("Unexpected fixture route " + path);
            };
            return JsonParser.parseString(reply);
        });
        var projects = api.projects(null);
        assertEquals("page/project", projects.cursor());
        var project = projects.items().getFirst();
        assertEquals("Команда доставки", project.name());
        assertEquals("SHIP-38", api.search(TaskcupApi.MY_ISSUES, null).items().getFirst().key());
        assertTrue(requests.getLast().url.endsWith("q=" + TaskcupApi.MY_ISSUES));
        String tql = "project = SHIP AND title ~ \"Отправление & выдача\"";
        assertEquals("page/issue", api.search(tql, "next/key").cursor());
        assertTrue(requests.getLast().url.endsWith("q=" + tql + "&cursor=next/key"));

        var types = api.types(project);
        assertEquals(List.of(new TaskcupApi.Choice(TYPE,"Ошибка")), types);
        assertEquals("SHIP-39", api.create(project, types.getFirst(), "Повторная выдача заказа").key());
        var created = requests.getLast();
        assertEquals("POST", created.method);
        assertEquals(TYPE, created.body.get("typeId").getAsString());
        assertEquals("Повторная выдача заказа", created.body.get("title").getAsString());

        var current = api.current("ship-38");
        api.transition(current, api.transitions(current.issue().key()).getFirst());
        var changed = requests.getLast();
        assertEquals("PATCH", changed.method);
        assertEquals(DONE, changed.body.get("statusId").getAsString());
        assertEquals(OPEN, changed.body.get("expectedStatusId").getAsString());
        assertEquals("SHIP-38-touch-unsafe", TaskcupApi.branchName(current.issue()));
    }

    public void testOriginAndTokenRejectCredentialsInUrlsAndMalformedInputs() {
        assertEquals(ORIGIN, TaskcupApi.origin(" HTTPS://taskcup.example.test/ ").toString());
        for (String origin : List.of("http://taskcup.example.test", "https://demo@taskcup.example.test",
            "https://taskcup.example.test/path", "https://taskcup.example.test?token=secret")) {
            assertEquals(400, org.junit.Assert.assertThrows(TaskcupApi.Failure.class, () -> TaskcupApi.origin(origin)).status);
        }
        assertEquals(401, org.junit.Assert.assertThrows(TaskcupApi.Failure.class, () -> new TaskcupApi(ORIGIN,"not-a-token")).status);
    }

    private static String page(String item, String cursor) {
        return "{\"items\":[" + item + "],\"nextCursor\":\"" + cursor + "\"}";
    }

    private record Request(String method, String url, JsonObject body) {}
}
