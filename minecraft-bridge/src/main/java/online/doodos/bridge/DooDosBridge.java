package online.doodos.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.bukkit.Bukkit;
import org.bukkit.plugin.java.JavaPlugin;

import java.io.IOException;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

public final class DooDosBridge extends JavaPlugin {
    private static final Pattern NICK = Pattern.compile("[A-Za-z0-9_]{3,16}");
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    private final AtomicBoolean polling = new AtomicBoolean(false);
    private final Set<String> completed = new HashSet<>();
    private final Set<String> inFlightChecks = ConcurrentHashMap.newKeySet();
    private Path completedFile;
    private String api;
    private String secret;

    @Override public void onEnable() {
        saveDefaultConfig();
        api = getConfig().getString("api-url", "").replaceAll("/+$", "");
        secret = getConfig().getString("bridge-secret", "");
        boolean apiMissing = api.isBlank();
        boolean secretMissing = secret.isBlank();
        boolean secretPlaceholder = secret.startsWith("PUT_");
        getLogger().info("Config check: api-url present=" + !apiMissing
                + ", bridge-secret present=" + !secretMissing
                + ", bridge-secret is placeholder=" + secretPlaceholder);
        if (apiMissing || secretMissing || secretPlaceholder) {
            getLogger().severe("Invalid bridge config. Check plugins/DooDosBridge/config.yml; secret value is never logged.");
            getServer().getPluginManager().disablePlugin(this);
            return;
        }
        completedFile = getDataFolder().toPath().resolve("completed-ids.txt");
        loadCompleted();
        long seconds = Math.max(3, getConfig().getLong("poll-interval-seconds", 5));
        Bukkit.getScheduler().runTaskTimerAsynchronously(this, this::poll, 20L, seconds * 20L);
        getLogger().info("DooDos payment bridge enabled.");
    }

    private synchronized void loadCompleted() {
        try {
            Files.createDirectories(completedFile.getParent());
            if (Files.exists(completedFile)) completed.addAll(Files.readAllLines(completedFile));
        } catch (IOException e) { getLogger().severe("Cannot load completed job IDs: " + e.getMessage()); }
    }

    private synchronized boolean isCompleted(String id) { return completed.contains(id); }

    private synchronized void markCompleted(String id) {
        if (!completed.add(id)) return;
        try {
            Files.writeString(completedFile, id + System.lineSeparator(), StandardCharsets.UTF_8,
                    Files.exists(completedFile) ? java.nio.file.StandardOpenOption.APPEND : java.nio.file.StandardOpenOption.CREATE);
        } catch (IOException e) { getLogger().severe("Could not persist completed job " + id + ": " + e.getMessage()); }
    }

    private HttpRequest.Builder request(String path) {
        return HttpRequest.newBuilder(URI.create(api + path)).timeout(Duration.ofSeconds(15))
                .header("Authorization", "Bearer " + secret).header("Accept", "application/json");
    }

    private void poll() {
        if (!polling.compareAndSet(false, true)) return;
        try {
            HttpResponse<String> response = http.send(request("/api/minecraft/next").GET().build(), HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) {
                getLogger().warning("Queue request failed: HTTP " + response.statusCode());
                return;
            }
            JsonObject root = JsonParser.parseString(response.body()).getAsJsonObject();
            if (root.has("check") && !root.get("check").isJsonNull()) {
                JsonObject check = root.getAsJsonObject("check");
                String checkId = check.get("id").getAsString();
                if (inFlightChecks.add(checkId)) {
                    String checkNick = check.get("playerName").getAsString();
                    String condition = check.get("condition").getAsString();
                    Bukkit.getScheduler().runTask(this, () -> processEligibilityCheck(checkId, checkNick, condition));
                }
                return;
            }
            if (!root.has("job") || root.get("job").isJsonNull()) return;
            JsonObject job = root.getAsJsonObject("job");
            String id = job.get("id").getAsString();
            String nick = job.get("playerName").getAsString();
            if (isCompleted(id)) {
                acknowledge(id, "completed", "");
                return;
            }
            if (!NICK.matcher(nick).matches()) {
                getLogger().severe("Rejected job " + id + ": invalid player nickname. It remains in the queue.");
                return;
            }
            JsonArray commands = job.getAsJsonArray("commands");
            if (commands == null || commands.isEmpty() || commands.size() > 10) {
                getLogger().severe("Rejected job " + id + ": invalid command list.");
                return;
            }
            String condition = job.has("condition") ? job.get("condition").getAsString() : "none";
            Bukkit.getScheduler().runTask(this, () -> executeJob(id, nick, commands, condition));
        } catch (Exception e) {
            getLogger().warning("Polling error: " + e.getMessage());
        } finally {
            polling.set(false);
        }
    }

    private void processEligibilityCheck(String id, String nick, String condition) {
        String reason;
        try {
            reason = NICK.matcher(nick).matches()
                    ? checkEligibility(condition, nick)
                    : "Некорректный ник игрока.";
        } catch (Exception e) {
            reason = "Ошибка проверки: " + e.getClass().getSimpleName();
            getLogger().warning("Eligibility check " + id + " failed: " + e.getMessage());
        }
        final String resultReason = reason;
        Bukkit.getScheduler().runTaskAsynchronously(this, () -> {
            try {
                JsonObject body = new JsonObject();
                body.addProperty("id", id);
                body.addProperty("eligible", resultReason == null);
                if (resultReason != null) body.addProperty("reason", resultReason);
                HttpRequest req = request("/api/minecraft/check-result")
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(body.toString())).build();
                HttpResponse<String> response = http.send(req, HttpResponse.BodyHandlers.ofString());
                if (response.statusCode() != 200) {
                    getLogger().warning("Could not return eligibility result " + id + ": HTTP " + response.statusCode());
                }
            } catch (Exception e) {
                getLogger().warning("Could not return eligibility result " + id + ": " + e.getMessage());
            } finally {
                inFlightChecks.remove(id);
            }
        });
    }

    private void executeJob(String id, String nick, JsonArray commands, String condition) {
        if (isCompleted(id)) { acknowledgeAsync(id, "completed", ""); return; }
        try {
            String rejection = checkEligibility(condition, nick);
            if (rejection != null) {
                getLogger().warning("Rejected DooDos job " + id + " for " + nick + ": " + rejection);
                acknowledgeAsync(id, "rejected", rejection);
                return;
            }
            for (int i = 0; i < commands.size(); i++) {
                String command = commands.get(i).getAsString().trim();
                if (command.isEmpty() || command.length() > 200 || command.contains("\n") || command.contains("\r")) {
                    throw new IllegalArgumentException("Invalid command at index " + i);
                }
                command = command.replace("%nickname%", nick);
                if (command.startsWith("/")) command = command.substring(1);
                if (command.isBlank()) throw new IllegalArgumentException("Empty command");
                boolean accepted = Bukkit.dispatchCommand(Bukkit.getConsoleSender(), command);
                if (!accepted) getLogger().warning("Command returned false for job " + id + ": " + command);
            }
            markCompleted(id);
            acknowledgeAsync(id, "completed", "");
            getLogger().info("Executed DooDos job " + id + " for " + nick + ".");
        } catch (Exception e) {
            getLogger().severe("Job " + id + " failed and was NOT acknowledged. Check console before retrying: " + e.getMessage());
        }
    }

    private String checkEligibility(String condition, String nick) throws Exception {
        if (condition == null || condition.isBlank() || condition.equals("none")) return null;

        if (condition.equals("lifestealz_eliminated")) {
            org.bukkit.plugin.Plugin lifeStealZ = Bukkit.getPluginManager().getPlugin("LifeStealZ");
            if (lifeStealZ == null || !lifeStealZ.isEnabled()) {
                return "LifeStealZ не найден или выключен; выдача отменена.";
            }
            Class<?> apiClass = Class.forName(
                    "com.zetaplugins.lifestealz.api.LifeStealZAPIImpl", true, lifeStealZ.getClass().getClassLoader());
            Constructor<?> constructor = null;
            for (Constructor<?> candidate : apiClass.getConstructors()) {
                if (candidate.getParameterCount() == 1
                        && candidate.getParameterTypes()[0].isAssignableFrom(lifeStealZ.getClass())) {
                    constructor = candidate;
                    break;
                }
            }
            if (constructor == null) return "Не удалось найти API LifeStealZ; выдача отменена.";
            Object apiObject = constructor.newInstance(lifeStealZ);
            Method isEliminated = apiClass.getMethod("isEliminated", UUID.class);
            UUID uuid = Bukkit.getOfflinePlayer(nick).getUniqueId();
            boolean eliminated = Boolean.TRUE.equals(isEliminated.invoke(apiObject, uuid));
            return eliminated ? null : "Игрок не исключён LifeStealZ (у него есть сердца).";
        }

        if (condition.equals("gravybam_banned")) {
            org.bukkit.plugin.Plugin gravyBam = Bukkit.getPluginManager().getPlugin("GravyBansAndMutes");
            if (gravyBam == null || !gravyBam.isEnabled()) {
                return "GravyBAM не найден или выключен; выдача отменена.";
            }
            Field managerField = gravyBam.getClass().getDeclaredField("punishments");
            managerField.setAccessible(true);
            Object manager = managerField.get(gravyBam);
            if (manager == null) return "Хранилище GravyBAM ещё не готово; выдача отменена.";
            ClassLoader loader = gravyBam.getClass().getClassLoader();
            Class<?> typeClass = Class.forName("ru.gravyby.bam.Punishment$Type", true, loader);
            @SuppressWarnings({"rawtypes", "unchecked"})
            Object banType = Enum.valueOf((Class<? extends Enum>) typeClass.asSubclass(Enum.class), "BAN");
            Method findByName = manager.getClass().getMethod("findByName", typeClass, String.class);
            Object activeBan = findByName.invoke(manager, banType, nick);
            return activeBan != null ? null : "У игрока нет активного бана в GravyBAM.";
        }

        return "Неизвестный тип проверки '" + condition + "'; выдача отменена.";
    }

    private void acknowledgeAsync(String id, String status, String reason) {
        Bukkit.getScheduler().runTaskAsynchronously(this, () -> acknowledge(id, status, reason));
    }

    private void acknowledge(String id, String status, String reason) {
        try {
            JsonObject body = new JsonObject();
            body.addProperty("id", id);
            body.addProperty("status", status);
            if (reason != null && !reason.isBlank()) body.addProperty("reason", reason);
            HttpRequest req = request("/api/minecraft/ack").header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(body.toString())).build();
            HttpResponse<String> response = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) getLogger().warning("Could not acknowledge job " + id + ": HTTP " + response.statusCode());
        } catch (Exception e) { getLogger().warning("Acknowledgement error for " + id + ": " + e.getMessage()); }
    }
}
