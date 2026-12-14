package dev.taskcup.ide;

import com.intellij.ide.BrowserUtil;
import com.intellij.ide.impl.TrustedProjects;
import com.intellij.openapi.actionSystem.AnAction;
import com.intellij.openapi.actionSystem.AnActionEvent;
import com.intellij.openapi.progress.ProcessCanceledException;
import com.intellij.openapi.progress.ProgressIndicator;
import com.intellij.openapi.progress.Task;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.ui.DialogWrapper;
import com.intellij.openapi.ui.Messages;
import com.intellij.ui.components.JBList;
import com.intellij.ui.components.JBScrollPane;
import git4idea.commands.Git;
import git4idea.commands.GitCommand;
import git4idea.commands.GitLineHandler;
import git4idea.repo.GitRepository;
import git4idea.repo.GitRepositoryManager;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.Supplier;
import javax.swing.DefaultListCellRenderer;
import javax.swing.JComponent;
import javax.swing.ListSelectionModel;
import org.jetbrains.annotations.NotNull;

public final class TaskcupActions {
    private static final String NAME = "Taskcup";

    private TaskcupActions() {}

    public static final class Connect extends AnAction {
        @Override
        public void actionPerformed(@NotNull AnActionEvent event) {
            var project = event.getProject();
            var dialog = new TaskcupLogin.LoginDialog(project);
            if (!dialog.showAndGet()) return;
            String address = dialog.addressValue();
            String token = dialog.tokenValue();
            background(project, () -> {
                TaskcupLogin.connect(address, token);
                return true;
            }, ignored -> info(project, TaskcupText.get("connected")));
        }
    }

    public static final class Disconnect extends AnAction {
        @Override
        public void actionPerformed(@NotNull AnActionEvent event) {
            var project = event.getProject();
            background(project, () -> {
                TaskcupLogin.disconnect();
                return true;
            }, ignored -> info(project, TaskcupText.get("disconnected")));
        }
    }

    public static final class MyIssues extends AnAction {
        @Override
        public void actionPerformed(@NotNull AnActionEvent event) {
            var project = event.getProject();
            connected(project, api -> search(project, api, TaskcupApi.MY_ISSUES, "myIssues"));
        }
    }

    public static final class Tql extends AnAction {
        @Override
        public void actionPerformed(@NotNull AnActionEvent event) {
            var project = event.getProject();
            String input = prompt(project, "query");
            if (input != null) connected(project, api -> search(project, api, input, "query"));
        }
    }

    public static final class TextSearch extends AnAction {
        @Override
        public void actionPerformed(@NotNull AnActionEvent event) {
            var project = event.getProject();
            String input = prompt(project, "textSearch");
            if (input != null) connected(project, api ->
                page(project, "textSearch", "noIssues", cursor -> api.textSearch(input, cursor), null,
                    item -> item.key() + " · " + item.title(), item -> issue(project, api, item)));
        }
    }

    public static final class Find extends AnAction {
        @Override
        public void actionPerformed(@NotNull AnActionEvent event) {
            var project = event.getProject();
            String key = prompt(project, "key");
            if (key != null) connected(project, api -> background(project, () -> api.find(key), item -> issue(project, api, item)));
        }
    }

    public static final class PullRequests extends AnAction {
        @Override
        public void actionPerformed(@NotNull AnActionEvent event) {
            var project = event.getProject();
            String key = prompt(project, "key");
            if (key != null) connected(project, api -> pulls(project, api, key));
        }
    }

    public static final class Create extends AnAction {
        @Override
        public void actionPerformed(@NotNull AnActionEvent event) {
            var project = event.getProject();
            connected(project, api -> page(project, "project", "noProjects", api::projects, null,
                item -> item.key() + " · " + item.name(), selected -> createIssue(project, api, selected)));
        }
    }

    public static final class Transition extends AnAction {
        @Override
        public void actionPerformed(@NotNull AnActionEvent event) {
            var project = event.getProject();
            String key = prompt(project, "key");
            if (key != null) connected(project, api -> transition(project, api, key));
        }
    }

    public static final class Assign extends AnAction {
        @Override
        public void actionPerformed(@NotNull AnActionEvent event) {
            var project = event.getProject();
            String key = prompt(project, "key");
            if (key != null) connected(project, api -> TaskcupForms.assign(project, api, key));
        }
    }

    public static final class Comments extends AnAction {
        @Override
        public void actionPerformed(@NotNull AnActionEvent event) {
            var project = event.getProject();
            String key = prompt(project, "key");
            if (key != null) connected(project, api -> TaskcupForms.comments(project, api, key));
        }
    }

    public static final class Branch extends AnAction {
        @Override
        public void actionPerformed(@NotNull AnActionEvent event) {
            var project = event.getProject();
            if (project == null) return;
            String key = prompt(project, "key");
            if (key != null) background(project, () -> TaskcupLogin.current().find(key), item -> branch(project, item));
        }
    }

    private static void connected(Project project, Consumer<TaskcupApi> action) {
        background(project, TaskcupLogin::current, action);
    }

    private static void search(Project project, TaskcupApi api, String query, String title) {
        page(project, title, "noIssues", cursor -> api.search(query, cursor), null,
            item -> item.key() + " · " + item.title(), item -> issue(project, api, item));
    }

    private static void issue(Project project, TaskcupApi api, TaskcupApi.Issue item) {
        var actions = new ArrayList<>(List.of(TaskcupText.get("browser"), TaskcupText.get("changeStatus"),
            TaskcupText.get("pulls"), TaskcupText.get("assign"), TaskcupText.get("comments")));
        if (project != null) actions.add(TaskcupText.get("branch"));
        switch (choose(project, item.key() + " · " + item.title(), actions)) {
            case 0 -> BrowserUtil.browse(api.issueUrl(item.key()));
            case 1 -> transition(project, api, item.key());
            case 2 -> pulls(project, api, item.key());
            case 3 -> TaskcupForms.assign(project, api, item.key());
            case 4 -> TaskcupForms.comments(project, api, item.key());
            case 5 -> branch(project, item);
        }
    }

    private static void pulls(Project project, TaskcupApi api, String key) {
        page(project, "pulls", "noPulls", cursor -> api.pulls(key, cursor), null,
            item -> item.repository() + " #" + item.number() + " · " + item.title(), item -> {
                if (item.url() != null) BrowserUtil.browse(item.url());
                else info(project, TaskcupText.get("missing"));
            });
    }

    private static void createIssue(Project project, TaskcupApi api, TaskcupApi.Project destination) {
        background(project, () -> api.types(destination), types -> {
            if (types.isEmpty()) {
                info(project, TaskcupText.get("noTypes"));
                return;
            }
            int selected = choose(project, TaskcupText.get("type"), types.stream().map(TaskcupApi.Choice::name).toList());
            if (selected < 0) return;
            String title = prompt(project, "summary");
            if (title == null) return;
            background(project, () -> api.create(destination, types.get(selected), title), result ->
                info(project, result.hidden() ? TaskcupText.get("issueHidden") : TaskcupText.get("issueCreated") + " · " + result.key()));
        });
    }

    private record Choices(TaskcupApi.Current issue, List<TaskcupApi.Transition> transitions) {}

    private static void transition(Project project, TaskcupApi api, String key) {
        background(project, () -> new Choices(api.current(key), api.transitions(key)), available -> {
            if (available.transitions().isEmpty()) {
                info(project, TaskcupText.get("noTransitions"));
                return;
            }
            int selected = choose(project, TaskcupText.get("changeStatus"),
                available.transitions().stream().map(item -> item.choice().name()).toList());
            if (selected < 0) return;
            var target = available.transitions().get(selected);
            TaskcupForms.transition(project, api, available.issue(), target);
        });
    }

    private static void branch(Project project, TaskcupApi.Issue item) {
        if (project == null) return;
        if (!TrustedProjects.isTrusted(project)) {
            info(project, TaskcupText.get("gitTrust"));
            return;
        }
        List<GitRepository> repositories = GitRepositoryManager.getInstance(project).getRepositories();
        if (repositories.isEmpty()) {
            info(project, TaskcupText.get("noRepos"));
            return;
        }
        int selected = repositories.size() == 1 ? 0 : choose(project, TaskcupText.get("repository"),
            repositories.stream().map(repo -> repo.getRoot().getPresentableUrl()).toList());
        if (selected < 0) return;
        var repository = repositories.get(selected);
        String name = TaskcupApi.branchName(item);
        background(project, () -> {
            if (!TrustedProjects.isTrusted(project)) throw new TaskcupApi.Failure(403);
            var command = new GitLineHandler(project, repository.getRoot(), GitCommand.CHECKOUT);
            command.addParameters("-b", name);
            var result = Git.getInstance().runCommand(command);
            if (result.success()) repository.update();
            return result.success();
        }, success -> info(project, success ? TaskcupText.get("branchCreated") + " · " + name : TaskcupText.get("branchFailed")));
    }

    private static <T> void page(Project project, String title, String empty, Function<String, TaskcupApi.Page<T>> load,
                                 String cursor, Function<T, String> label, Consumer<T> pick) {
        background(project, () -> load.apply(cursor), data -> {
            if (data.items().isEmpty()) {
                info(project, TaskcupText.get(empty));
                return;
            }
            var names = new ArrayList<>(data.items().stream().map(label).toList());
            if (data.cursor() != null) names.add(TaskcupText.get("more"));
            int selected = choose(project, TaskcupText.get(title), names);
            if (selected < 0) return;
            if (selected == data.items().size()) page(project, title, empty, load, data.cursor(), label, pick);
            else pick.accept(data.items().get(selected));
        });
    }

    static int choose(Project project, String label, List<String> names) {
        var dialog = new IssueChoice(project, label, names);
        return dialog.showAndGet() ? dialog.list.getSelectedIndex() : -1;
    }

    private static final class IssueChoice extends DialogWrapper {
        private final JBList<String> list;

        IssueChoice(Project project, String label, List<String> items) {
            super(project);
            setTitle(label);
            list = new JBList<>(items);
            list.getAccessibleContext().setAccessibleName(label);
            list.setSelectionMode(ListSelectionModel.SINGLE_SELECTION);
            list.setSelectedIndex(0);
            list.setVisibleRowCount(Math.min(10, items.size()));
            list.setCellRenderer(new DefaultListCellRenderer() {
                @Override
                public java.awt.Component getListCellRendererComponent(javax.swing.JList<?> owner, Object value,
                        int index, boolean selected, boolean focus) {
                    putClientProperty("html.disable", Boolean.TRUE);
                    return super.getListCellRendererComponent(owner, value, index, selected, focus);
                }
            });
            init();
        }

        @Override
        protected JComponent createCenterPanel() { return new JBScrollPane(list); }

        @Override
        public JComponent getPreferredFocusedComponent() { return list; }
    }

    static String prompt(Project project, String label) {
        return Messages.showInputDialog(project, TaskcupText.get(label), NAME, null);
    }

    static void info(Project project, String message) {
        Messages.showInfoMessage(project, message, NAME);
    }

    static <T> void background(Project project, Supplier<T> operation, Consumer<T> success) {
        new Task.Backgroundable(project, NAME, false) {
            private T result;
            private int status;

            @Override
            public void run(@NotNull ProgressIndicator indicator) {
                try {
                    result = operation.get();
                } catch (TaskcupApi.Failure exception) {
                    status = exception.status;
                } catch (ProcessCanceledException exception) {
                    throw exception;
                } catch (RuntimeException exception) {
                    status = 500;
                }
            }

            @Override
            public void onSuccess() {
                if (project != null && project.isDisposed()) return;
                if (status == 0) success.accept(result);
                else Messages.showErrorDialog(project, TaskcupText.failure(status), NAME);
            }
        }.queue();
    }
}
