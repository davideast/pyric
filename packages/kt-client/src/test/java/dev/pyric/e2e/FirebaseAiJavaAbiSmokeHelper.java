package dev.pyric.e2e;

import com.google.firebase.FirebaseApp;
import com.google.firebase.ai.Chat;
import com.google.firebase.ai.FirebaseAI;
import com.google.firebase.ai.GenerativeModel;
import com.google.firebase.ai.type.BlockReason;
import com.google.firebase.ai.type.Candidate;
import com.google.firebase.ai.type.Citation;
import com.google.firebase.ai.type.CitationMetadata;
import com.google.firebase.ai.type.Content;
import com.google.firebase.ai.type.ContentModality;
import com.google.firebase.ai.type.FinishReason;
import com.google.firebase.ai.type.FunctionCallPart;
import com.google.firebase.ai.type.FunctionCallingConfig;
import com.google.firebase.ai.type.FunctionDeclaration;
import com.google.firebase.ai.type.FunctionResponsePart;
import com.google.firebase.ai.type.GenerateContentResponse;
import com.google.firebase.ai.type.GenerationConfig;
import com.google.firebase.ai.type.GenerativeBackend;
import com.google.firebase.ai.type.HarmBlockMethod;
import com.google.firebase.ai.type.HarmBlockThreshold;
import com.google.firebase.ai.type.HarmCategory;
import com.google.firebase.ai.type.HarmProbability;
import com.google.firebase.ai.type.HarmSeverity;
import com.google.firebase.ai.type.RequestOptions;
import com.google.firebase.ai.type.SafetyRating;
import com.google.firebase.ai.type.SafetySetting;
import com.google.firebase.ai.type.Schema;
import com.google.firebase.ai.type.StringFormat;
import com.google.firebase.ai.type.TextPart;
import com.google.firebase.ai.type.ThinkingConfig;
import com.google.firebase.ai.type.Tool;
import com.google.firebase.ai.type.ToolConfig;
import com.google.firebase.ai.type.UsageMetadata;
import dev.pyric.bridge.PyricBridgeClient;
import java.lang.reflect.Modifier;
import java.util.Arrays;
import java.util.Calendar;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Pure Java bytecode caller that links directly against upstream @JvmStatic, @JvmOverloads,
 * @JvmName, and @JvmField ABI entries on com.google.firebase.ai.* and feeds real live-host calls.
 */
public final class FirebaseAiJavaAbiSmokeHelper {

    private FirebaseAiJavaAbiSmokeHelper() {}

    public static GenerativeModel buildForwardCompatModelFromJava(
            FirebaseApp app, PyricBridgeClient bridge) {
        GenerativeBackend google = GenerativeBackend.googleAI();
        GenerativeBackend vertexDefault = GenerativeBackend.vertexAI();
        GenerativeBackend vertexRegional = GenerativeBackend.vertexAI("us-central1");
        GenerativeBackend agentDefault = GenerativeBackend.agentPlatform();
        GenerativeBackend agentGlobal = GenerativeBackend.agentPlatform("global");
        if (!"us-central1".equals(vertexDefault.getLocation())
                || !"us-central1".equals(vertexRegional.getLocation())
                || !"global".equals(agentDefault.getLocation())
                || !"global".equals(agentGlobal.getLocation())) {
            throw new AssertionError("Unexpected GenerativeBackend default locations");
        }

        FirebaseAI ai = FirebaseAI.getInstance(app, bridge, google);
        // Exercise 1-arg @JvmOverloads generativeModel and 0-arg startChat from Java.
        GenerativeModel minimalModel = ai.generativeModel("gemini-2.5-flash");
        Chat minimalChat = minimalModel.startChat();
        if (!minimalChat.getHistory().isEmpty()) {
            throw new AssertionError("Expected empty initial Chat history");
        }

        // Exercise builders, @JvmField constants, SafetySetting @JvmOverloads, and RequestOptions.
        GenerationConfig genConfig = GenerationConfig.builder()
                .setTemperature(0.2f)
                .setThinkingConfig(
                        ThinkingConfig.builder()
                                .setThinkingBudget(64)
                                .setIncludeThoughts(false)
                                .build())
                .build();
        List<SafetySetting> safetySettings = Collections.singletonList(
                new SafetySetting(HarmCategory.HARASSMENT, HarmBlockThreshold.MEDIUM_AND_ABOVE));
        SafetySetting vertexSafety = new SafetySetting(
                HarmCategory.HATE_SPEECH,
                HarmBlockThreshold.LOW_AND_ABOVE,
                HarmBlockMethod.PROBABILITY);
        if (vertexSafety.getMethod() != HarmBlockMethod.PROBABILITY) {
            throw new AssertionError("Expected HarmBlockMethod.PROBABILITY");
        }

        Content systemInstruction = new Content.Builder()
                .addText("Respond with forward-compatible wire metadata.")
                .build();
        RequestOptions defaultOpts = new RequestOptions();
        RequestOptions customOpts = new RequestOptions(15_000L);
        if (defaultOpts.getTimeoutInMillis() <= 0L || customOpts.getTimeoutInMillis() != 15_000L) {
            throw new AssertionError("Unexpected RequestOptions timeout");
        }

        // Exercise 7-arg @JvmOverloads generativeModel signature directly from Java.
        return ai.generativeModel(
                "gemini-2.5-flash",
                genConfig,
                safetySettings,
                Collections.<Tool>emptyList(),
                new ToolConfig(),
                systemInstruction,
                customOpts);
    }

    public static Content buildPromptContentFromJava(String text) {
        TextPart signedPart = TextPart.createWithThinking(text, false, null);
        Content built = new Content.Builder()
                .setRole("user")
                .addPart(signedPart)
                .build();
        // Exercise Content.Builder addText / addInlineData / addFileData and Content copy overload.
        Content extra = new Content.Builder()
                .addText("aux")
                .addInlineData(new byte[] {1, 2}, "application/octet-stream")
                .addFileData("gs://demo-bucket/items/ref.txt", "text/plain")
                .build();
        if (extra.getParts().size() != 3 || !"user".equals(extra.copy().getRole())) {
            throw new AssertionError("Unexpected Content.Builder part count");
        }
        return built;
    }

    public static GenerativeModel buildJavaStructuredSchemaModel(
            FirebaseApp app, PyricBridgeClient bridge) throws Exception {
        // Verify Schema.boolean static JVM method exists (keyword in Java source).
        if (!Modifier.isStatic(Schema.class.getMethod("boolean").getModifiers())) {
            throw new AssertionError("Expected static Schema.boolean()");
        }

        Map<String, Schema> properties = new LinkedHashMap<>();
        properties.put("id", Schema.str("Item id", false, new StringFormat.Custom("uuid"), "Id"));
        properties.put("count", Schema.numInt("Item count"));
        properties.put("seq", Schema.numLong());
        properties.put("ratio", Schema.numFloat());
        properties.put("weight", Schema.numDouble());
        properties.put("state", Schema.enumeration(Arrays.asList("OPEN", "CLOSED")));
        properties.put("tags", Schema.array(Schema.str()));
        properties.put(
                "unionValue",
                Schema.anyOf(Arrays.asList(Schema.enumeration(Arrays.asList("ONE", "TWO")), Schema.numInt())));

        Schema rootSchema = Schema.obj(
                properties,
                Collections.singletonList("seq"),
                "Java structured item",
                false,
                "Item",
                Arrays.asList("state", "count", "id", "unionValue", "tags", "ratio", "weight", "seq"));

        GenerationConfig config = GenerationConfig.builder()
                .setResponseMimeType("application/json")
                .setResponseSchema(rootSchema)
                .build();

        FunctionDeclaration declNoParams = new FunctionDeclaration("pingItem", "Ping item");
        FunctionDeclaration declWithParams = new FunctionDeclaration(
                "fetchItem",
                "Fetch item",
                Collections.singletonMap("id", Schema.str()),
                Collections.<String>emptyList());
        Tool tool = Tool.functionDeclarations(Arrays.asList(declNoParams, declWithParams));
        ToolConfig noneConfig = new ToolConfig(FunctionCallingConfig.none());
        if (FunctionCallingConfig.auto().getMode() != FunctionCallingConfig.Mode.AUTO
                || FunctionCallingConfig.any().getMode() != FunctionCallingConfig.Mode.ANY
                || FunctionCallingConfig.any(Collections.singletonList("fetchItem")).getMode()
                        != FunctionCallingConfig.Mode.ANY) {
            throw new AssertionError("Unexpected FunctionCallingConfig factory modes");
        }

        // Exercise FunctionCallPart and FunctionResponsePart @JvmOverloads constructors.
        FunctionCallPart sampleCall = new FunctionCallPart("fetchItem");
        FunctionResponsePart sampleRes = new FunctionResponsePart(
                "fetchItem", Collections.<String, Object>singletonMap("ok", Boolean.TRUE));
        if (!"fetchItem".equals(sampleCall.getName()) || !"fetchItem".equals(sampleRes.getName())) {
            throw new AssertionError("Unexpected FunctionCallPart/FunctionResponsePart names");
        }

        FirebaseAI ai = FirebaseAI.getInstance(app, bridge);
        return ai.generativeModel(
                "gemini-2.5-flash",
                config,
                null,
                Collections.singletonList(tool),
                noneConfig);
    }

    public static void assertForwardCompatResponseFromJava(GenerateContentResponse response) {
        if (!"Hello world!".equals(response.getText())) {
            throw new AssertionError("Unexpected response text: " + response.getText());
        }
        Candidate first = response.getCandidates().get(0);
        if (first.getFinishReason() != FinishReason.STOP) {
            throw new AssertionError("Expected FinishReason.STOP");
        }
        SafetyRating unknownRating = first.getSafetyRatings().get(0);
        if (unknownRating.getCategory() != HarmCategory.UNKNOWN
                || unknownRating.getProbability() != HarmProbability.UNKNOWN
                || unknownRating.getSeverity() != HarmSeverity.UNKNOWN) {
            throw new AssertionError("Expected UNKNOWN harm enum fallbacks");
        }
        SafetyRating knownRating = first.getSafetyRatings().get(1);
        if (knownRating.getSeverity() != HarmSeverity.HIGH) {
            throw new AssertionError("Expected HarmSeverity.HIGH");
        }

        CitationMetadata citationMetadata = first.getCitationMetadata();
        if (citationMetadata == null || citationMetadata.getCitations().size() != 2) {
            throw new AssertionError("Expected 2 decoded citations");
        }
        Citation fullDateCitation = citationMetadata.getCitations().get(0);
        Calendar fullCal = fullDateCitation.getPublicationDate();
        if (fullCal == null
                || fullCal.get(Calendar.YEAR) != 2024
                || fullCal.get(Calendar.MONTH) != Calendar.NOVEMBER
                || fullCal.get(Calendar.DAY_OF_MONTH) != 15) {
            throw new AssertionError("Unexpected full publicationDate");
        }
        Citation partialDateCitation = citationMetadata.getCitations().get(1);
        Calendar partialCal = partialDateCitation.getPublicationDate();
        if (partialCal == null
                || partialCal.get(Calendar.YEAR) != 2025
                || partialCal.get(Calendar.MONTH) != Calendar.JANUARY
                || partialCal.get(Calendar.DAY_OF_MONTH) != 1) {
            throw new AssertionError("Unexpected clamped partial publicationDate");
        }

        UsageMetadata usage = response.getUsageMetadata();
        if (usage == null
                || usage.getPromptTokensDetails().get(0).getModality() != ContentModality.UNSPECIFIED
                || usage.getCandidatesTokensDetails().get(0).getModality() != ContentModality.AUDIO
                || usage.getCacheTokensDetails().get(0).getModality() != ContentModality.DOCUMENT
                || usage.getToolUsePromptTokensDetails().get(0).getModality() != ContentModality.VIDEO) {
            throw new AssertionError("Unexpected UsageMetadata modality decoding");
        }
        if (BlockReason.UNKNOWN.getOrdinal() != 0 || FinishReason.UNKNOWN.getOrdinal() != 0) {
            throw new AssertionError("Unexpected UNKNOWN enum ordinals");
        }
    }
}
