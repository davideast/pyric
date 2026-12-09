import java.net.URI

plugins {
    id("com.android.library") version "8.7.3" apply false
    id("org.jetbrains.kotlin.android") version "2.0.21" apply false
    id("org.jetbrains.kotlin.jvm") version "2.0.21" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.0.21" apply false
}

val pyricVersion = providers.gradleProperty("pyricVersion").orElse("0.1.0-SNAPSHOT").get()
val pyricMavenRepoPath = providers.gradleProperty("pyricMavenRepo")
    .orElse(layout.buildDirectory.dir("maven-repo").map { it.asFile.absolutePath })
    .get()

val pyricMavenRepoUri: URI = if (
    pyricMavenRepoPath.startsWith("file:") ||
    pyricMavenRepoPath.startsWith("http://") ||
    pyricMavenRepoPath.startsWith("https://")
) {
    uri(pyricMavenRepoPath)
} else {
    file(pyricMavenRepoPath).toURI()
}

extra["pyricVersion"] = pyricVersion
extra["pyricMavenRepo"] = pyricMavenRepoPath
extra["pyricMavenRepoUri"] = pyricMavenRepoUri

subprojects {
    group = "dev.pyric"
    version = pyricVersion
}
