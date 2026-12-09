pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

val pyricMavenRepoPath = providers.gradleProperty("pyricMavenRepo").get()
val pyricMavenRepoUri = if (
    pyricMavenRepoPath.startsWith("file:") ||
    pyricMavenRepoPath.startsWith("http://") ||
    pyricMavenRepoPath.startsWith("https://")
) {
    uri(pyricMavenRepoPath)
} else {
    file(pyricMavenRepoPath).toURI()
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        maven {
            url = pyricMavenRepoUri
            content {
                includeGroup("dev.pyric")
            }
        }
        google()
        mavenCentral()
    }
}

rootProject.name = "pyric-android-consumer-smoke"

include(":app")
