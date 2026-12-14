package dev.taskcup.ide;

import com.intellij.credentialStore.CredentialAttributes;
import com.intellij.credentialStore.CredentialAttributesKt;
import com.intellij.ide.passwordSafe.PasswordSafe;
import com.intellij.ide.util.PropertiesComponent;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.ui.DialogWrapper;
import com.intellij.ui.components.JBPasswordField;
import com.intellij.ui.components.JBTextField;
import com.intellij.util.ui.FormBuilder;
import java.util.Arrays;
import javax.swing.JComponent;

final class TaskcupLogin {
    private static final String ORIGIN = "dev.taskcup.jetbrains.origin";

    static synchronized TaskcupApi current() {
        String address = address();
        if (address == null) throw new TaskcupApi.Failure(401);
        String token = PasswordSafe.getInstance().getPassword(credential(address));
        if (token == null) throw new TaskcupApi.Failure(401);
        return new TaskcupApi(address, token);
    }

    static void connect(String input, String token) {
        String address = TaskcupApi.origin(input).toString();
        new TaskcupApi(address, token).projects(null);
        synchronized (TaskcupLogin.class) {
            String previous = address();
            var passwordSafe = PasswordSafe.getInstance();
            passwordSafe.setPassword(credential(address), token);
            PropertiesComponent.getInstance().setValue(ORIGIN, address);
            if (previous != null && !previous.equals(address)) passwordSafe.set(credential(previous), null);
        }
    }

    static synchronized void disconnect() {
        String address = address();
        if (address != null) PasswordSafe.getInstance().set(credential(address), null);
        PropertiesComponent.getInstance().unsetValue(ORIGIN);
    }

    private static String address() {
        return PropertiesComponent.getInstance().getValue(ORIGIN);
    }

    private static CredentialAttributes credential(String address) {
        return new CredentialAttributes(CredentialAttributesKt.generateServiceName("Taskcup", address), address);
    }

    static final class LoginDialog extends DialogWrapper {
        private final JBTextField address = new JBTextField(40);
        private final JBPasswordField token = new JBPasswordField();

        LoginDialog(Project project) {
            super(project);
            setTitle(TaskcupText.get("login"));
            address.setText(TaskcupLogin.address());
            init();
        }

        @Override
        protected JComponent createCenterPanel() {
            return FormBuilder.createFormBuilder().addLabeledComponent(TaskcupText.get("server"), address)
                .addLabeledComponent(TaskcupText.get("token"), token).getPanel();
        }

        @Override
        public JComponent getPreferredFocusedComponent() { return address; }

        String addressValue() { return address.getText(); }

        String tokenValue() {
            char[] value = token.getPassword();
            try {
                return new String(value).strip();
            } finally {
                Arrays.fill(value, '\0');
                token.setText("");
            }
        }
    }
}
