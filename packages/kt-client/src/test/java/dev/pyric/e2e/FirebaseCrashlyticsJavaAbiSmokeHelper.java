package dev.pyric.e2e;

import com.google.firebase.Firebase;
import com.google.firebase.FirebaseApp;
import com.google.firebase.crashlytics.FirebaseCrashlytics;
import com.google.firebase.crashlytics.FirebaseCrashlyticsKt;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import kotlin.Unit;
import kotlin.jvm.functions.Function1;

/**
 * Pure Java bytecode caller linking directly against FirebaseCrashlyticsKt and both
 * primitive boolean and boxed java.lang.Boolean setCrashlyticsCollectionEnabled overloads
 * for live-host conformance verification.
 */
public final class FirebaseCrashlyticsJavaAbiSmokeHelper {

    private FirebaseCrashlyticsJavaAbiSmokeHelper() {}

    public static void assertJvmAbiBytecodeSignatures() throws Exception {
        Class<?> ktxClass = Class.forName("com.google.firebase.crashlytics.FirebaseCrashlyticsKt");

        Method getCrashlytics = ktxClass.getMethod("getCrashlytics", Firebase.class);
        Method appCrashlytics = ktxClass.getMethod("crashlytics", Firebase.class, FirebaseApp.class);
        Method setCustomKeys =
                ktxClass.getMethod("setCustomKeys", FirebaseCrashlytics.class, Function1.class);
        Method recordException = ktxClass.getMethod(
                "recordException", FirebaseCrashlytics.class, Throwable.class, Function1.class);
        Method recordFatalException = ktxClass.getMethod(
                "recordFatalException", FirebaseCrashlytics.class, Throwable.class, Function1.class);

        for (Method m :
                new Method[] {
                    getCrashlytics, appCrashlytics, setCustomKeys, recordException, recordFatalException
                }) {
            if (!Modifier.isStatic(m.getModifiers())) {
                throw new AssertionError("Expected static KTX method: " + m);
            }
        }
        if (!FirebaseCrashlytics.class.equals(getCrashlytics.getReturnType())
                || !FirebaseCrashlytics.class.equals(appCrashlytics.getReturnType())) {
            throw new AssertionError("Expected FirebaseCrashlytics return type on KTX getters");
        }

        Method primSetEnabled = FirebaseCrashlytics.class.getMethod(
                "setCrashlyticsCollectionEnabled", boolean.class);
        Method boxedSetEnabled = FirebaseCrashlytics.class.getMethod(
                "setCrashlyticsCollectionEnabled", Boolean.class);
        if (primSetEnabled.equals(boxedSetEnabled)) {
            throw new AssertionError("Expected distinct primitive boolean and boxed Boolean methods");
        }
        if (!void.class.equals(primSetEnabled.getReturnType())
                || !void.class.equals(boxedSetEnabled.getReturnType())) {
            throw new AssertionError("Expected void return type on setCrashlyticsCollectionEnabled");
        }

        Method didCrashMethod = FirebaseCrashlytics.class.getMethod("didCrashOnPreviousExecution");
        if (!boolean.class.equals(didCrashMethod.getReturnType())) {
            throw new AssertionError("Expected primitive boolean return type on didCrashOnPreviousExecution");
        }
        Method simNoArg = FirebaseCrashlytics.class.getMethod("simulatePreviousCrashForTest");
        Method simBoolArg = FirebaseCrashlytics.class.getMethod("simulatePreviousCrashForTest", boolean.class);
        if (!void.class.equals(simNoArg.getReturnType())
                || !void.class.equals(simBoolArg.getReturnType())) {
            throw new AssertionError("Expected void return type on simulatePreviousCrashForTest");
        }
    }

    public static FirebaseCrashlytics resolveDefaultFromJava() {
        return FirebaseCrashlyticsKt.getCrashlytics(Firebase.INSTANCE);
    }

    public static FirebaseCrashlytics resolveAppFromJava(FirebaseApp app) {
        return FirebaseCrashlyticsKt.crashlytics(Firebase.INSTANCE, app);
    }

    public static void setCollectionEnabledPrimitiveFromJava(
            FirebaseCrashlytics crashlytics, boolean enabled) {
        crashlytics.setCrashlyticsCollectionEnabled(enabled);
    }

    public static void setCollectionEnabledBoxedFromJava(
            FirebaseCrashlytics crashlytics, Boolean enabled) {
        crashlytics.setCrashlyticsCollectionEnabled(enabled);
    }

    public static void setCustomKeysAndRecordViaKtxFromJava(FirebaseCrashlytics crashlytics) {
        FirebaseCrashlyticsKt.setCustomKeys(
                crashlytics,
                builder -> {
                    builder.key("scope", "users/u-java-abi");
                    builder.key("javaAbi", true);
                    return Unit.INSTANCE;
                });
        FirebaseCrashlyticsKt.recordException(
                crashlytics,
                new IllegalStateException("java-abi-nonfatal"),
                builder -> {
                    builder.key("abiCase", "nonfatal");
                    return Unit.INSTANCE;
                });
        FirebaseCrashlyticsKt.recordFatalException(
                crashlytics,
                new RuntimeException("java-abi-fatal"),
                builder -> {
                    builder.key("abiCase", "fatal");
                    return Unit.INSTANCE;
                });
    }
}
