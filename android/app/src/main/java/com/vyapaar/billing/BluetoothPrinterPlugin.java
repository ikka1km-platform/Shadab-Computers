package com.vyapaar.billing;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothSocket;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintManager;
import android.util.Base64;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.OutputStream;
import java.lang.reflect.Method;
import java.util.Set;
import java.util.UUID;

@CapacitorPlugin(
    name = "BluetoothPrinter",
    permissions = {
        @Permission(
            alias = "bluetooth",
            strings = {
                Manifest.permission.BLUETOOTH,
                Manifest.permission.BLUETOOTH_ADMIN
            }
        ),
        @Permission(
            alias = "bluetoothConnect",
            strings = {
                Manifest.permission.BLUETOOTH_CONNECT,
                Manifest.permission.BLUETOOTH_SCAN
            }
        )
    }
)
public class BluetoothPrinterPlugin extends Plugin {

    // Standard Bluetooth Serial Port Profile (SPP) RFCOMM UUID
    private static final UUID SPP_UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");

    private boolean checkBluetoothPermissions() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return getActivity().checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
        }
        return true;
    }

    @PluginMethod
    public void listPairedDevices(PluginCall call) {
        if (!checkBluetoothPermissions()) {
            requestPermissionForAlias("bluetoothConnect", call, "listPairedDevicesCallback");
            return;
        }

        try {
            BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
            if (adapter == null) {
                JSObject ret = new JSObject();
                ret.put("devices", new JSArray());
                ret.put("bluetoothEnabled", false);
                ret.put("error", "Bluetooth hardware is not supported on this device.");
                call.resolve(ret);
                return;
            }

            if (!adapter.isEnabled()) {
                JSObject ret = new JSObject();
                ret.put("devices", new JSArray());
                ret.put("bluetoothEnabled", false);
                ret.put("error", "Bluetooth is turned off in Android settings.");
                call.resolve(ret);
                return;
            }

            Set<BluetoothDevice> pairedDevices = adapter.getBondedDevices();
            JSArray devicesArray = new JSArray();

            if (pairedDevices != null) {
                for (BluetoothDevice device : pairedDevices) {
                    JSObject devObj = new JSObject();
                    String name = device.getName();
                    devObj.put("name", name != null ? name : "Unknown Bluetooth Device");
                    devObj.put("address", device.getAddress());
                    devObj.put("type", "bluetooth");
                    devicesArray.put(devObj);
                }
            }

            JSObject ret = new JSObject();
            ret.put("devices", devicesArray);
            ret.put("bluetoothEnabled", true);
            call.resolve(ret);
        } catch (SecurityException se) {
            call.reject("Bluetooth permission denied by system: " + se.getMessage());
        } catch (Exception e) {
            call.reject("Error fetching paired Bluetooth devices: " + e.getMessage());
        }
    }

    @PermissionCallback
    private void listPairedDevicesCallback(PluginCall call) {
        if (checkBluetoothPermissions()) {
            listPairedDevices(call);
        } else {
            call.reject("Bluetooth connect permission is required to find paired printers.");
        }
    }

    @PluginMethod
    public void openBluetoothSettings(PluginCall call) {
        try {
            Intent intent = new Intent(android.provider.Settings.ACTION_BLUETOOTH_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getActivity().startActivity(intent);
            call.resolve(new JSObject().put("success", true));
        } catch (Exception e) {
            call.reject("Could not open Bluetooth settings: " + e.getMessage());
        }
    }

    @PluginMethod
    public void printRaw(PluginCall call) {
        if (!checkBluetoothPermissions()) {
            requestPermissionForAlias("bluetoothConnect", call, "printRawCallback");
            return;
        }

        final String address = call.getString("address");
        final String base64Data = call.getString("data");

        if (address == null || address.isEmpty()) {
            call.reject("Printer Bluetooth MAC address is required.");
            return;
        }

        if (base64Data == null || base64Data.isEmpty()) {
            call.reject("No print data provided.");
            return;
        }

        final BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
        if (adapter == null) {
            call.reject("Bluetooth is not supported on this device.");
            return;
        }
        if (!adapter.isEnabled()) {
            call.reject("Bluetooth is turned off in Android settings. Please turn on Bluetooth.");
            return;
        }

        // Run connection and print in background thread to prevent ANR / UI freezing
        new Thread(() -> {
            BluetoothSocket socket = null;
            try {
                byte[] bytesToPrint = Base64.decode(base64Data, Base64.DEFAULT);
                BluetoothDevice device = adapter.getRemoteDevice(address.trim());

                try {
                    adapter.cancelDiscovery();
                } catch (Exception ignored) {}

                Exception lastErr = null;

                // Strategy 1: Insecure RFCOMM SPP (Standard for ESC/POS battery thermal printers)
                try {
                    socket = device.createInsecureRfcommSocketToServiceRecord(SPP_UUID);
                    socket.connect();
                } catch (Exception e1) {
                    lastErr = e1;
                    if (socket != null) {
                        try { socket.close(); } catch (Exception ignored) {}
                        socket = null;
                    }
                }

                // Strategy 2: Secure RFCOMM SPP
                if (socket == null || !socket.isConnected()) {
                    try {
                        socket = device.createRfcommSocketToServiceRecord(SPP_UUID);
                        socket.connect();
                    } catch (Exception e2) {
                        lastErr = e2;
                        if (socket != null) {
                            try { socket.close(); } catch (Exception ignored) {}
                            socket = null;
                        }
                    }
                }

                // Strategy 3: Reflection Insecure RFCOMM Channel 1 (For Chinese thermal printer chips)
                if (socket == null || !socket.isConnected()) {
                    try {
                        Method m = device.getClass().getMethod("createInsecureRfcommSocket", int.class);
                        socket = (BluetoothSocket) m.invoke(device, 1);
                        if (socket != null) {
                            socket.connect();
                        }
                    } catch (Exception e3) {
                        lastErr = e3;
                        if (socket != null) {
                            try { socket.close(); } catch (Exception ignored) {}
                            socket = null;
                        }
                    }
                }

                // Strategy 4: Reflection Secure RFCOMM Channel 1
                if (socket == null || !socket.isConnected()) {
                    try {
                        Method m = device.getClass().getMethod("createRfcommSocket", int.class);
                        socket = (BluetoothSocket) m.invoke(device, 1);
                        if (socket != null) {
                            socket.connect();
                        }
                    } catch (Exception e4) {
                        lastErr = e4;
                        if (socket != null) {
                            try { socket.close(); } catch (Exception ignored) {}
                            socket = null;
                        }
                    }
                }

                if (socket == null || !socket.isConnected()) {
                    throw new Exception("Unable to connect to printer (" + address + "): " + (lastErr != null ? lastErr.getMessage() : "Connection refused or out of range"));
                }

                OutputStream os = socket.getOutputStream();
                os.write(bytesToPrint);
                os.flush();

                // Wait 1200ms so slower 58mm battery thermal printers finish receiving the buffer before closing socket
                Thread.sleep(1200);

                socket.close();
                socket = null;

                JSObject ret = new JSObject();
                ret.put("success", true);
                ret.put("message", "Print job sent to " + address);
                call.resolve(ret);
            } catch (SecurityException se) {
                call.reject("Bluetooth permission required: " + se.getMessage());
            } catch (Exception e) {
                call.reject("Thermal printer error: " + e.getMessage());
            } finally {
                if (socket != null) {
                    try { socket.close(); } catch (Exception ignored) {}
                }
            }
        }).start();
    }

    @PermissionCallback
    private void printRawCallback(PluginCall call) {
        if (checkBluetoothPermissions()) {
            printRaw(call);
        } else {
            call.reject("Bluetooth permission denied. Cannot transmit print data.");
        }
    }

    @PluginMethod
    public void printDocument(PluginCall call) {
        final String htmlContent = call.getString("html");
        final String jobName = call.getString("title", "Receipt Print");

        if (htmlContent == null || htmlContent.isEmpty()) {
            call.reject("HTML content is required");
            return;
        }

        getActivity().runOnUiThread(() -> {
            try {
                WebView printWebView = new WebView(getActivity());
                printWebView.setWebViewClient(new WebViewClient() {
                    @Override
                    public void onPageFinished(WebView view, String url) {
                        PrintManager printManager = (PrintManager) getActivity().getSystemService(Context.PRINT_SERVICE);
                        if (printManager != null) {
                            PrintDocumentAdapter printAdapter = printWebView.createPrintDocumentAdapter(jobName);
                            PrintAttributes.Builder builder = new PrintAttributes.Builder();
                            builder.setColorMode(PrintAttributes.COLOR_MODE_MONOCHROME);
                            printManager.print(jobName, printAdapter, builder.build());
                            call.resolve(new JSObject().put("success", true));
                        } else {
                            call.reject("Android Print Service unavailable.");
                        }
                    }
                });
                printWebView.loadDataWithBaseURL(null, htmlContent, "text/html", "UTF-8", null);
            } catch (Exception e) {
                call.reject("Native print failed: " + e.getMessage());
            }
        });
    }
}
