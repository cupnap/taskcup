package dev.taskcup.ide;

import com.intellij.DynamicBundle;

final class TaskcupText extends DynamicBundle {
    private static final TaskcupText INSTANCE = new TaskcupText();

    private TaskcupText() {
        super("messages.TaskcupBundle");
    }

    static String get(String key) {
        return INSTANCE.getMessage(key);
    }

    static String failure(int status) {
        return get(switch (status) {
            case 400, 422 -> "invalid";
            case 401 -> "auth";
            case 403 -> "denied";
            case 404 -> "missing";
            case 409 -> "conflict";
            case 429, 503 -> "unavailable";
            default -> "failed";
        });
    }
}
