package com.vyapaar.billing;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(BluetoothPrinterPlugin.class);
        registerPlugin(NativeSharePlugin.class);
        super.onCreate(savedInstanceState);

        bridge.getWebView().setWebViewClient(new BridgeWebViewClient(bridge) {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleUrl(view, request.getUrl().toString());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleUrl(view, url);
            }

            private boolean handleUrl(WebView view, String url) {
                if (url == null) return false;
                boolean isDial = url.startsWith("tel:");
                boolean isExternalScheme =
                    isDial ||
                    url.startsWith("mailto:") ||
                    url.startsWith("sms:") ||
                    url.startsWith("smsto:") ||
                    url.startsWith("upi:") ||
                    url.startsWith("geo:") ||
                    url.startsWith("intent://") ||
                    url.startsWith("whatsapp://") ||
                    url.contains("wa.me") ||
                    url.contains("api.whatsapp.com");

                if (isExternalScheme) {
                    try {
                        Intent intent;
                        if (url.startsWith("intent://")) {
                            intent = Intent.parseUri(url, Intent.URI_INTENT_SCHEME);
                        } else if (isDial) {
                            intent = new Intent(Intent.ACTION_DIAL, Uri.parse(url));
                        } else if (url.startsWith("mailto:")) {
                            intent = new Intent(Intent.ACTION_SENDTO, Uri.parse(url));
                        } else {
                            intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                        }
                        if (intent != null) {
                            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(intent);
                        }
                    } catch (Exception e) {
                        e.printStackTrace();
                    }
                    // Always return true for external schemes so WebView never shows ERR_UNKNOWN_URL_SCHEME
                    return true;
                }
                return super.shouldOverrideUrlLoading(view, url);
            }
        });
    }
}
