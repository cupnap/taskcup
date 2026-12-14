package dev.taskcup.ide;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.ui.DialogWrapper;
import com.intellij.openapi.ui.InputValidator;
import com.intellij.openapi.ui.Messages;
import com.intellij.openapi.ui.ValidationInfo;
import com.intellij.ui.components.JBScrollPane;
import com.intellij.ui.components.JBTextArea;
import java.net.URI;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;
import java.util.function.Consumer;
import java.util.function.Function;
import javax.swing.JComponent;
import javax.swing.SwingUtilities;

import static dev.taskcup.ide.TaskcupActions.background;
import static dev.taskcup.ide.TaskcupActions.choose;
import static dev.taskcup.ide.TaskcupActions.info;
import static dev.taskcup.ide.TaskcupActions.prompt;

final class TaskcupForms {
    private TaskcupForms() {}

    static void transition(Project project, TaskcupApi api, TaskcupApi.Current issue, TaskcupApi.Transition target) {
        if (target.required().isEmpty()) {
            commitTransition(project, issue, target, () -> api.transition(issue, target));
            return;
        }
        background(project, () -> {
            var form = api.transitionForm(issue.issue().key(), target);
            if (!form.expectedStatusId().equals(issue.statusId())) throw new TaskcupApi.Failure(409);
            return form;
        }, form -> collectFields(project, api, issue, target, form, new JsonObject(), 0));
    }

    private static void collectFields(Project project, TaskcupApi api, TaskcupApi.Current issue, TaskcupApi.Transition target,
        TaskcupApi.TransitionForm form, JsonObject values, int index) {
        if (index == form.fields().size()) {
            commitTransition(project, issue, target, () -> api.transition(issue, target, form, values));
            return;
        }
        var field = form.fields().get(index);
        String title = field.name() == null ? TaskcupText.get("field." + field.id()) : field.name();
        fieldInput(project, api, issue.issue(), target, field, title, value -> {
            values.add(field.id(), value);
            SwingUtilities.invokeLater(() -> {
                if (project == null || !project.isDisposed()) collectFields(project, api, issue, target, form, values, index + 1);
            });
        });
    }

    private static void commitTransition(Project project, TaskcupApi.Current issue, TaskcupApi.Transition target, Runnable commit) {
        background(project, () -> {
            commit.run();
            return issue.issue().key() + " · " + target.choice().name();
        }, result -> info(project, result));
    }

    static void assign(Project project, TaskcupApi api, String key) {
        background(project, () -> api.assignment(key), current ->
            chooseAssignee(project, api, current.issue().key(), TaskcupText.get("assign"), null, id -> {
                if (Objects.equals(id, current.assigneeId())) return;
                background(project, () -> {
                    api.assign(current, id);
                    return current.issue().key();
                }, assigned -> info(project, assigned + " · " + TaskcupText.get("assigned")));
            }));
    }

    private static void chooseAssignee(Project project, TaskcupApi api, String key, String title, String statusId,
        Consumer<String> result) {
        String name = prompt(project, "findPerson");
        if (name != null) assigneePage(project, api, key, title, statusId, name, null, result);
    }

    private static void assigneePage(Project project, TaskcupApi api, String key, String title, String statusId, String name,
        String cursor, Consumer<String> result) {
        background(project, () -> api.assignees(key, name, cursor, statusId), available -> {
            var page = available.page();
            var names = new ArrayList<>(page.items().stream().map(TaskcupApi.Choice::name).toList());
            if (available.allowUnassigned() && name.isBlank()) names.add(TaskcupText.get("unassigned"));
            int count = names.size();
            if (page.cursor() != null) names.add(TaskcupText.get("more"));
            if (names.isEmpty()) { info(project, TaskcupText.get("noOptions")); return; }
            int index = choose(project, title, names);
            if (index < 0) return;
            if (index == count) {
                assigneePage(project, api, key, title, statusId, name, page.cursor(), result);
            } else if (index == page.items().size()) {
                result.accept(null);
            } else {
                result.accept(page.items().get(index).id());
            }
        });
    }

    static void comments(Project project, TaskcupApi api, String key) {
        background(project, () -> api.find(key), issue -> commentPage(project, api, issue, null));
    }

    private static void commentPage(Project project, TaskcupApi api, TaskcupApi.Issue issue, String cursor) {
        background(project, () -> api.comments(issue.key(), cursor), page -> {
            var choices = new ArrayList<>(List.of(TaskcupText.get("addComment")));
            for (var comment : page.items()) {
                String preview = comment.body().replaceAll("\\s+", " ");
                if (preview.length() > 100) preview = preview.substring(0, 100) + "…";
                choices.add(comment.author() + " · " + preview);
            }
            if (page.cursor() != null) choices.add(TaskcupText.get("more"));
            int index = choose(project, issue.key() + " · " + TaskcupText.get("comments"), choices);
            if (index < 0) return;
            if (index == 0) {
                var editor = new TextDialog(project, TaskcupText.get("addComment"), "", true);
                if (!editor.showAndGet()) return;
                String body = editor.text();
                background(project, () -> {
                    api.addComment(issue, body);
                    return issue.key();
                }, key -> info(project, key + " · " + TaskcupText.get("commentAdded")));
            } else if (index <= page.items().size()) {
                var comment = page.items().get(index - 1);
                new TextDialog(project, comment.author(), comment.body(), false).show();
            } else {
                commentPage(project, api, issue, page.cursor());
            }
        });
    }

    private static void fieldInput(Project project, TaskcupApi api, TaskcupApi.Issue issue, TaskcupApi.Transition target,
        TaskcupApi.Field field, String name, Consumer<JsonElement> value) {
        switch (field.kind()) {
            case "assignee" -> chooseAssignee(project, api, issue.key(), name, target.choice().id(),
                id -> { if (id != null) value.accept(new JsonPrimitive(id)); });
            case "select", "radio" -> {
                var picked = pick(project, name, field.options().stream().map(TaskcupApi.Option::choice).toList());
                if (picked != null) value.accept(new JsonPrimitive(picked.id()));
            }
            case "cascade" -> {
                var picked = pick(project, name, field.options().stream().filter(option -> option.parentId() == null)
                    .map(TaskcupApi.Option::choice).toList());
                if (picked == null) return;
                var children = field.options().stream().filter(option -> picked.id().equals(option.parentId()))
                    .map(TaskcupApi.Option::choice).toList();
                var values = new JsonArray();
                values.add(picked.id());
                if (!children.isEmpty()) {
                    var names = new ArrayList<>(List.of(TaskcupText.get("parentOnly")));
                    names.addAll(children.stream().map(TaskcupApi.Choice::name).toList());
                    int child = choose(project, name, names);
                    if (child < 0) return;
                    if (child > 0) values.add(children.get(child - 1).id());
                }
                value.accept(values);
            }
            case "multiselect", "checkboxes" -> pickValues(project, name, true, field.options().stream()
                .map(TaskcupApi.Option::choice).toList(), null, new ArrayList<>(), cursor -> {}, value);
            case "user", "users", "version", "versions", "group", "groups", "project" ->
                referencePage(project, name, List.of("users","versions","groups").contains(field.kind()),
                    cursor -> api.references(issue.projectId(), field.kind(), cursor), null, new ArrayList<>(), value);
            case "textarea" -> {
                var editor = new TextDialog(project, name, "", true);
                if (editor.showAndGet()) value.accept(new JsonPrimitive(editor.text()));
            }
            case "readonly", "hidden-switch" -> info(project, name + " · " + TaskcupText.get("noOptions"));
            default -> {
                Function<String, JsonElement> parser = text -> fieldValue(field, text);
                String hint = switch (field.kind()) {
                    case "date" -> TaskcupText.get("date");
                    case "datetime" -> TaskcupText.get("datetime");
                    case "labels" -> TaskcupText.get("comma");
                    default -> null;
                };
                String input = Messages.showInputDialog(project, hint == null ? name : name + " (" + hint + ")",
                    "Taskcup", null, "", new InputValidator() {
                        @Override public boolean checkInput(String input) { return parser.apply(input) != null; }
                        @Override public boolean canClose(String input) { return checkInput(input); }
                    });
                if (input != null) value.accept(parser.apply(input));
            }
        }
    }

    private static TaskcupApi.Choice pick(Project project, String name, List<TaskcupApi.Choice> values) {
        if (values.isEmpty()) { info(project, name + " · " + TaskcupText.get("noOptions")); return null; }
        int index = choose(project, name, values.stream().map(TaskcupApi.Choice::name).toList());
        return index < 0 ? null : values.get(index);
    }

    private static void referencePage(Project project, String title, boolean multiple,
        Function<String, TaskcupApi.Page<TaskcupApi.Choice>> load, String cursor, List<String> selected, Consumer<JsonElement> result) {
        background(project, () -> load.apply(cursor), page -> pickValues(project, title, multiple, page.items(), page.cursor(),
            selected, next -> referencePage(project, title, multiple, load, next, selected, result), result));
    }

    private static void pickValues(Project project, String title, boolean multiple, List<TaskcupApi.Choice> choices,
        String next, List<String> selected, Consumer<String> more, Consumer<JsonElement> result) {
        while (true) {
            var options = choices.stream().filter(option -> !selected.contains(option.id())).toList();
            var names = new ArrayList<>(options.stream().map(TaskcupApi.Choice::name).toList());
            if (!selected.isEmpty()) names.add(TaskcupText.get("done"));
            if (next != null) names.add(TaskcupText.get("more"));
            if (names.isEmpty()) { info(project, title + " · " + TaskcupText.get("noOptions")); return; }
            int index = choose(project, title, names);
            if (index < 0) return;
            if (index < options.size()) {
                String id = options.get(index).id();
                if (!multiple) { result.accept(new JsonPrimitive(id)); return; }
                selected.add(id);
                if (selected.size() < 100) continue;
            } else if (selected.isEmpty() || index > options.size()) {
                more.accept(next);
                return;
            }
            var value = new JsonArray();
            selected.forEach(value::add);
            result.accept(value);
            return;
        }
    }

    static JsonElement fieldValue(TaskcupApi.Field field, String input) {
        String text = input.strip();
        if (text.isEmpty() || text.codePoints().anyMatch(TaskcupApi::invalidTextCodePoint)) return null;
        try {
            return switch (field.kind()) {
                case "number" -> {
                    if (!text.matches("[+-]?(?:\\d+(?:[.,]\\d*)?|[.,]\\d+)(?:[eE][+-]?\\d+)?")) yield null;
                    double number = Double.parseDouble(text.replace(',', '.'));
                    yield Double.isFinite(number) ? new JsonPrimitive(number) : null;
                }
                case "date" -> text.matches("\\d{4}-\\d{2}-\\d{2}") && LocalDate.parse(text).getYear() > 0
                    ? new JsonPrimitive(text) : null;
                case "datetime" -> OffsetDateTime.parse(text).getYear() > 0
                    ? new JsonPrimitive(OffsetDateTime.parse(text).toInstant().toString()) : null;
                case "labels" -> labels(field.id(), text);
                case "url" -> {
                    var url = URI.create(text);
                    String scheme = url.getScheme();
                    yield text.length() <= 2048 && url.getRawAuthority() != null &&
                        ("https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme)) ? new JsonPrimitive(text) : null;
                }
                default -> text.length() <= 255 && !text.contains("\n") && !text.contains("\r") ? new JsonPrimitive(text) : null;
            };
        } catch (IllegalArgumentException | DateTimeParseException invalid) {
            return null;
        }
    }

    private static JsonArray labels(String field, String text) {
        boolean core = field.equals("labels");
        var labels = new LinkedHashSet<String>();
        for (String item : text.split(",")) {
            String label = item.strip();
            if (label.length() > (core ? 64 : 255)) return null;
            if (!label.isEmpty()) labels.add(label);
        }
        if (labels.isEmpty() || labels.size() > (core ? 30 : 100)) return null;
        var values = new JsonArray();
        labels.forEach(values::add);
        return values;
    }

    private static final class TextDialog extends DialogWrapper {
        private final JBTextArea editor;
        private final boolean editable;

        TextDialog(Project project, String title, String initial, boolean editable) {
            super(project);
            this.editable = editable;
            setTitle(title);
            editor = new JBTextArea();
            editor.setRows(10);
            editor.setColumns(52);
            editor.setText(initial);
            editor.setLineWrap(true);
            editor.setWrapStyleWord(true);
            editor.setEditable(editable);
            editor.getAccessibleContext().setAccessibleName(title);
            init();
        }

        String text() { return editor.getText(); }

        @Override protected JComponent createCenterPanel() { return new JBScrollPane(editor); }
        @Override public JComponent getPreferredFocusedComponent() { return editor; }
        @Override protected ValidationInfo doValidate() {
            if (editable && (text().isBlank() || text().length() > 20000 ||
                text().codePoints().anyMatch(TaskcupApi::invalidTextCodePoint))) return new ValidationInfo(TaskcupText.get("invalid"), editor);
            return null;
        }
    }
}
