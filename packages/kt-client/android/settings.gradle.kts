pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "pyric-android-publish"

include(":pyric-android")
include(":pyric-debug-compose")
include(":pyric-gms-tasks-stub")
include(":pyric-kt")
